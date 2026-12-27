import { createHmac, randomUUID } from 'node:crypto';

const BASE_URL = (process.env.API_BASE_URL || 'https://tomato-backend-api-j5i8.onrender.com').replace(/\/$/, '');
const PAYMENT_SECRET = process.env.PAYMENT_WEBHOOK_SECRET;
if (!PAYMENT_SECRET) throw new Error('PAYMENT_WEBHOOK_SECRET is required');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const checks = [];

function record(name, details = '') {
  checks.push({ name, result: 'PASS', details });
  console.log(`PASS: ${name}${details ? ` — ${details}` : ''}`);
}

async function request(path, { method = 'GET', token, headers = {}, body, rawBody, timeoutMs = 20000 } = {}) {
  const requestHeaders = { ...headers };
  if (token) requestHeaders.authorization = `Bearer ${token}`;
  if (rawBody !== undefined) requestHeaders['content-type'] = 'application/json';
  else if (body !== undefined) requestHeaders['content-type'] = 'application/json';

  const response = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: requestHeaders,
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs)
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, headers: response.headers, data, text };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function expectStatus(response, expected, label) {
  assert(response.status === expected,
    `${label}: expected HTTP ${expected}, got ${response.status}; body=${JSON.stringify(response.data)}`);
}

async function waitForReady() {
  const deadline = Date.now() + 180_000;
  let lastError = 'not attempted';
  while (Date.now() < deadline) {
    try {
      const response = await request('/ready', { timeoutMs: 10000 });
      if (response.status === 200 && response.data?.status === 'ready') return;
      lastError = `HTTP ${response.status}: ${JSON.stringify(response.data)}`;
    } catch (error) {
      lastError = error.message;
    }
    await sleep(5000);
  }
  throw new Error(`Deployment did not become ready within 180s: ${lastError}`);
}

async function readSseUntil(reader, decoder, needle, timeoutMs) {
  let accumulated = '';
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    const result = await Promise.race([
      reader.read(),
      sleep(remaining).then(() => { throw new Error(`Timed out waiting for SSE marker: ${needle}`); })
    ]);
    if (result.done) break;
    accumulated += decoder.decode(result.value, { stream: true });
    if (accumulated.includes(needle)) return accumulated;
  }
  throw new Error(`SSE stream ended before marker ${needle}. Received: ${accumulated}`);
}

async function main() {
  console.log(`Testing ${BASE_URL}`);
  await waitForReady();
  record('Readiness endpoint', 'GET /ready returned ready');

  const health = await request('/health');
  expectStatus(health, 200, 'Health endpoint');
  assert(health.data?.status === 'ok', 'Health endpoint returned an unexpected payload');
  record('Health endpoint', 'GET /health returned status=ok');

  const openapi = await request('/docs/json');
  expectStatus(openapi, 200, 'OpenAPI document');
  assert(openapi.data?.openapi, 'OpenAPI JSON is missing the openapi version');
  record('OpenAPI document', 'GET /docs/json returned a valid OpenAPI document');

  const actorResponse = await request('/api/eval/actors', {
    method: 'POST',
    body: {
      riders: 1,
      restaurants: 1,
      customers: 2,
      near: { lat: 28.6139, lng: 77.2090 },
      rider_capacity: 2
    }
  });
  expectStatus(actorResponse, 201, 'Evaluation actor creation');
  const rider = actorResponse.data?.riders?.[0];
  const restaurant = actorResponse.data?.restaurants?.[0];
  const customer = actorResponse.data?.customers?.[0];
  const otherCustomer = actorResponse.data?.customers?.[1];
  assert(rider?.id && rider?.token && restaurant?.id && restaurant?.token &&
    customer?.id && customer?.token && otherCustomer?.token,
    'Evaluation actor response did not include all required actors');
  record('Evaluation actor creation', 'Created 1 rider, 1 restaurant and 2 customers');

  const restaurantLocation = await request(`/api/restaurants/${restaurant.id}/location`, {
    method: 'POST',
    token: restaurant.token,
    body: { lat: 28.6139, lng: 77.2090 }
  });
  expectStatus(restaurantLocation, 200, 'Restaurant location setup');
  record('Restaurant dispatch location', 'Restaurant set its own dispatch origin');

  const idempotencyKey = `deploy-smoke-${randomUUID()}`;
  const orderPayload = {
    restaurantId: restaurant.id,
    items: [{ name: 'Deployment smoke test item', quantity: 1, unitPrice: 149.00 }],
    deliveryAddress: {
      address: 'Deployment test delivery point, New Delhi',
      lat: 28.6145,
      lng: 77.2095
    }
  };

  const created = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'idempotency-key': idempotencyKey },
    body: orderPayload
  });
  expectStatus(created, 201, 'Create order');
  const orderId = created.data?.id;
  assert(orderId && created.data?.paymentStatus === 'PENDING', 'New order did not start with PENDING payment');
  record('Order creation', `Created order ${orderId}`);

  const retry = await request('/api/orders', {
    method: 'POST',
    token: customer.token,
    headers: { 'idempotency-key': idempotencyKey },
    body: orderPayload
  });
  expectStatus(retry, 200, 'Idempotent order retry');
  assert(retry.data?.id === orderId && retry.data?.idempotentReplay === true,
    'Idempotent retry did not return the original order');
  record('Idempotency', 'Retry returned the same order without creating a duplicate');

  const unauthorizedRead = await request(`/api/orders/${orderId}`, { token: otherCustomer.token });
  expectStatus(unauthorizedRead, 403, 'Cross-customer order access');
  record('Customer data isolation', 'A different customer received HTTP 403');

  const rawWebhook = JSON.stringify({
    id: `deploy-smoke-payment-${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 149.00 }
  });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = createHmac('sha256', PAYMENT_SECRET)
    .update(`${timestamp}.${rawWebhook}`)
    .digest('hex');
  const signatureHeader = `t=${timestamp},v1=${signature}`;

  const forgedWebhook = await request('/api/payments/webhook', {
    method: 'POST',
    headers: { 'x-signature': `t=${timestamp},v1=${'0'.repeat(64)}` },
    rawBody: rawWebhook
  });
  expectStatus(forgedWebhook, 401, 'Forged payment webhook');
  record('Payment signature rejection', 'Forged HMAC received HTTP 401');

  const validWebhook = await request('/api/payments/webhook', {
    method: 'POST',
    headers: { 'x-signature': signatureHeader },
    rawBody: rawWebhook
  });
  expectStatus(validWebhook, 200, 'Valid payment webhook');
  assert(validWebhook.data?.received === true, 'Valid webhook was not acknowledged');
  record('Payment webhook', 'Valid HMAC marked the payment as received');

  const replayWebhook = await request('/api/payments/webhook', {
    method: 'POST',
    headers: { 'x-signature': signatureHeader },
    rawBody: rawWebhook
  });
  expectStatus(replayWebhook, 409, 'Payment webhook replay');
  record('Webhook replay protection', 'Replayed payment event received HTTP 409');

  const accepted = await request(`/api/orders/${orderId}/status`, {
    method: 'POST', token: restaurant.token, body: { status: 'ACCEPTED' }
  });
  expectStatus(accepted, 200, 'Restaurant accepts paid order');
  const ready = await request(`/api/orders/${orderId}/status`, {
    method: 'POST', token: restaurant.token, body: { status: 'READY' }
  });
  expectStatus(ready, 200, 'Restaurant marks order ready');
  record('Order state transitions', 'Payment succeeded; restaurant moved PLACED → ACCEPTED → READY');

  let offers = [];
  const offerDeadline = Date.now() + 22000;
  while (Date.now() < offerDeadline) {
    const offerResponse = await request(`/api/riders/${rider.id}/offers`, { token: rider.token });
    expectStatus(offerResponse, 200, 'List rider offers');
    offers = offerResponse.data?.offers ?? [];
    if (offers.some(offer => offer.order_id === orderId)) break;
    await sleep(400);
  }
  const offer = offers.find(item => item.order_id === orderId);
  assert(offer?.offer_id, 'Dispatch worker did not create a rider offer within 22 seconds');
  record('Asynchronous rider dispatch', `Worker created offer ${offer.offer_id}`);

  const acceptedOffer = await request(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    method: 'POST', token: rider.token, body: {}
  });
  expectStatus(acceptedOffer, 200, 'Rider accepts dispatch offer');
  assert(acceptedOffer.data?.offer?.status === 'ACCEPTED', 'Rider offer was not marked accepted');
  record('Rider offer acceptance', 'Assigned rider accepted the pending offer');

  const orderAfterAssignment = await request(`/api/orders/${orderId}`, { token: customer.token });
  expectStatus(orderAfterAssignment, 200, 'Read assigned order');
  assert(orderAfterAssignment.data?.riderId === rider.id, 'Order riderId does not match the accepting rider');
  record('Rider assignment persistence', 'Order references the rider who accepted the offer');

  const controller = new AbortController();
  const tracking = await fetch(`${BASE_URL}/api/orders/${orderId}/track`, {
    headers: { authorization: `Bearer ${customer.token}` },
    signal: controller.signal
  });
  expectStatus({ status: tracking.status, data: null }, 200, 'SSE tracking subscription');
  assert((tracking.headers.get('content-type') || '').includes('text/event-stream'),
    'Tracking endpoint did not return text/event-stream');
  const reader = tracking.body.getReader();
  const decoder = new TextDecoder();
  try {
    const snapshot = await readSseUntil(reader, decoder, 'tracking.snapshot', 8000);
    record('SSE tracking snapshot', 'Customer stream received the initial assigned-rider snapshot');

    const locationPing = await request(`/api/riders/${rider.id}/location`, {
      method: 'POST',
      token: rider.token,
      body: { lat: 28.6142, lng: 77.2098, speedMps: 4.5, heading: 90 }
    });
    expectStatus(locationPing, 200, 'Rider location ping');

    const liveUpdate = await readSseUntil(reader, decoder, 'tracking.location', 8000);
    assert(liveUpdate.includes('tracking.location'), 'SSE location event was not received');
    record('Live rider location event', 'Customer SSE stream received the rider location update');
  } finally {
    controller.abort();
    await reader.cancel().catch(() => undefined);
  }

  const pickedUp = await request(`/api/orders/${orderId}/status`, {
    method: 'POST', token: rider.token, body: { status: 'PICKED_UP' }
  });
  expectStatus(pickedUp, 200, 'Rider marks order picked up');

  const delivered = await request(`/api/orders/${orderId}/status`, {
    method: 'POST', token: rider.token, body: { status: 'DELIVERED' }
  });
  expectStatus(delivered, 200, 'Rider marks order delivered');

  const finalOrder = await request(`/api/orders/${orderId}`, { token: customer.token });
  expectStatus(finalOrder, 200, 'Read delivered order');
  assert(finalOrder.data?.status === 'DELIVERED', 'Final order status is not DELIVERED');
  record('Delivery completion', 'Rider moved the order to DELIVERED; final state persisted');

  console.log(JSON.stringify({
    status: 'passed',
    baseUrl: BASE_URL,
    orderId,
    riderId: rider.id,
    checks
  }, null, 2));
}

main().catch(error => {
  console.error('DEPLOYED E2E TEST FAILED');
  console.error(error?.stack ?? error);
  process.exitCode = 1;
});
