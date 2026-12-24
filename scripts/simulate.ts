import { createHmac, randomUUID } from 'node:crypto';
import 'dotenv/config';

type Actor = { id: string; token: string; capacity?: number };
type RiderActor = Actor & { capacity: number };
const baseUrl = process.env.API_BASE_URL ?? 'http://localhost:3000';
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const center = { lat: Number(process.env.SIM_LAT ?? 28.6139), lng: Number(process.env.SIM_LNG ?? 77.209) };
const riderCount = Number(process.env.SIM_RIDERS ?? 100);
const orderCount = Number(process.env.SIM_ORDERS ?? 200);
const durationSeconds = Number(process.env.SIM_DURATION_SECONDS ?? 120);
const tickMs = 5_000;

async function api<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  const headers = new Headers(options.headers);
  if (options.body && !headers.has('content-type')) headers.set('content-type', 'application/json');
  if (token) headers.set('authorization', `Bearer ${token}`);
  const response = await fetch(`${baseUrl}${path}`, { ...options, headers });
  const body = await response.json().catch(() => null) as any;
  if (!response.ok) throw new Error(`${options.method ?? 'GET'} ${path} failed (${response.status}): ${JSON.stringify(body)}`);
  return body as T;
}

async function signPayment(orderId: string, amount: number) {
  const rawBody = JSON.stringify({ id: `evt_${randomUUID()}`, type: 'payment.succeeded', data: { order_id: orderId, amount } });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
  await api('/api/payments/webhook', {
    method: 'POST', body: rawBody,
    headers: { 'x-signature': `t=${timestamp},v1=${signature}` }
  });
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function mapLimit<T>(items: T[], limit: number, fn: (item: T, index: number) => Promise<void>) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      await fn(items[index]!, index);
    }
  });
  await Promise.all(workers);
}

async function main() {
  console.log(`Starting simulator: ${orderCount} orders, ${riderCount} riders, ${durationSeconds}s`);
  const actors = await api<{ riders: RiderActor[]; restaurants: Actor[]; customers: Actor[] }>('/api/eval/actors', {
    method: 'POST', body: JSON.stringify({
      riders: riderCount, restaurants: 1, customers: orderCount,
      near: center, rider_capacity: 2
    })
  });
  const restaurant = actors.restaurants[0];
  if (!restaurant) throw new Error('Evaluation actor endpoint returned no restaurant');
  await api(`/api/restaurants/${restaurant.id}/location`, { method: 'POST', body: JSON.stringify(center) }, restaurant.token);

  const orders: Array<{ id: string; customer: Actor }> = [];
  await mapLimit(actors.customers, 25, async (customer, index) => {
    const delivery = {
      lat: center.lat + 0.012 + (index % 10) * 0.0004,
      lng: center.lng + 0.012 + (Math.floor(index / 10) % 10) * 0.0004
    };
    const created = await api<{ order: { id: string; total: number } }>('/api/orders', {
      method: 'POST',
      headers: { 'Idempotency-Key': `sim-${randomUUID()}` },
      body: JSON.stringify({
        restaurantId: restaurant.id,
        items: [{ name: 'Simulator meal', quantity: 1, unitPrice: 199 }],
        deliveryAddress: { ...delivery, address: `Simulator delivery ${index + 1}` }
      })
    }, customer.token);
    await signPayment(created.order.id, created.order.total);
    await api(`/api/orders/${created.order.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'ACCEPTED' }) }, restaurant.token);
    await api(`/api/orders/${created.order.id}/status`, { method: 'POST', body: JSON.stringify({ status: 'READY' }) }, restaurant.token);
    orders[index] = { id: created.order.id, customer };
  });
  console.log(`Created and paid ${orders.length} orders; dispatch is running asynchronously.`);

  const assigned = new Map<string, { rider: RiderActor; acceptedAtTick: number }>();
  const durationTicks = Math.ceil(durationSeconds * 1000 / tickMs);
  for (let tick = 0; tick < durationTicks; tick++) {
    await mapLimit(actors.riders, 40, async (rider, index) => {
      const angle = tick * 0.08 + index * 0.13;
      const lat = center.lat + Math.cos(angle) * 0.004;
      const lng = center.lng + Math.sin(angle) * 0.004;
      await api(`/api/riders/${rider.id}/location`, {
        method: 'POST', body: JSON.stringify({ lat, lng, speedMps: 4.5, heading: ((angle * 180 / Math.PI) + 360) % 360 })
      }, rider.token);
      const response = await api<{ offers: Array<{ offer_id: string; order_id: string }> }>(`/api/riders/${rider.id}/offers`, {}, rider.token);
      for (const offer of response.offers) {
        try {
          await api(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, { method: 'POST', body: '{}' }, rider.token);
          assigned.set(offer.order_id, { rider, acceptedAtTick: tick });
          await api(`/api/orders/${offer.order_id}/status`, { method: 'POST', body: JSON.stringify({ status: 'PICKED_UP' }) }, rider.token);
        } catch (error) {
          // An offer can expire while this polling loop is in flight; that is an expected race.
          if (!(error instanceof Error) || !/offer expired|no longer available|no longer pending/i.test(error.message)) throw error;
        }
      }
    });

    const delivered = [...assigned.entries()].filter(([, value]) => tick - value.acceptedAtTick >= 3);
    await mapLimit(delivered, 30, async ([orderId, value]) => {
      await api(`/api/orders/${orderId}/status`, { method: 'POST', body: JSON.stringify({ status: 'DELIVERED' }) }, value.rider.token);
      assigned.delete(orderId);
    });

    const active = await Promise.all(actors.riders.map(rider => api<{ offers: unknown[] }>(`/api/riders/${rider.id}/offers`, {}, rider.token)));
    const pending = active.reduce((sum, result) => sum + result.offers.length, 0);
    console.log(`tick ${tick + 1}/${durationTicks}: assigned=${assigned.size} pendingOffers=${pending}`);
    if (tick + 1 < durationTicks) await sleep(tickMs);
  }

  const completed = await Promise.all(orders.map(async item => {
    const response = await api<{ order: { status: string } }>(`/api/orders/${item.id}`, {}, item.customer.token);
    return response.order.status;
  }));
  console.log({ created: orders.length, assignedOrCompleted: completed.filter(s => ['READY', 'PICKED_UP', 'DELIVERED'].includes(s)).length, delivered: completed.filter(s => s === 'DELIVERED').length, stillReady: completed.filter(s => s === 'READY').length });
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
