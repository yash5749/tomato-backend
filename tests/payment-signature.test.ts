import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifyWebhookSignature } from '../src/modules/payments/signature.js';

const secret = 'whsec_aiopen_r2_test';
const rawBody = '{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"2f15e43e-5b4b-48f4-9c93-c8e17a508a8d","amount":125.5}}';
const now = 1_800_000_000;
const sign = (timestamp: number, body = rawBody) => {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${digest}`;
};

test('payment webhook accepts a valid HMAC over the exact raw body', () => {
  assert.equal(verifyWebhookSignature(sign(now), rawBody, secret, now), true);
});

test('payment webhook rejects body changes, forged signatures and stale timestamps', () => {
  assert.equal(verifyWebhookSignature(sign(now), `${rawBody} `, secret, now), false);
  assert.equal(verifyWebhookSignature(`t=${now},v1=${'0'.repeat(64)}`, rawBody, secret, now), false);
  assert.equal(verifyWebhookSignature(sign(now - 301), rawBody, secret, now), false);
  assert.equal(verifyWebhookSignature(undefined, rawBody, secret, now), false);
});
