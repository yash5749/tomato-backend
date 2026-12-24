import { createHmac, randomUUID } from 'node:crypto';
import 'dotenv/config';

const baseUrl = process.env.API_BASE_URL ?? 'http://localhost:3000';
const secret = process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const [orderId, amountValue] = process.argv.slice(2);
if (!orderId || !amountValue || !Number.isFinite(Number(amountValue))) {
  console.error('Usage: npm run sign-payment -- <order-id> <amount-in-rupees>');
  process.exit(1);
}
const rawBody = JSON.stringify({
  id: `evt_${randomUUID()}`,
  type: 'payment.succeeded',
  data: { order_id: orderId, amount: Number(amountValue) }
});
const timestamp = Math.floor(Date.now() / 1000);
const signature = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
const response = await fetch(`${baseUrl}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-signature': `t=${timestamp},v1=${signature}` },
  body: rawBody
});
console.log(response.status, await response.text());
if (!response.ok) process.exitCode = 1;
