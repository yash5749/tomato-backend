import test from 'node:test';
import assert from 'node:assert/strict';
import { canTransition } from '../src/modules/orders/state-machine.js';

test('order state machine accepts only legal forward transitions', () => {
  assert.equal(canTransition('PLACED', 'ACCEPTED'), true);
  assert.equal(canTransition('ACCEPTED', 'READY'), true);
  assert.equal(canTransition('READY', 'PICKED_UP'), true);
  assert.equal(canTransition('PICKED_UP', 'DELIVERED'), true);
  assert.equal(canTransition('PLACED', 'CANCELLED'), true);
  assert.equal(canTransition('ACCEPTED', 'CANCELLED'), true);
  assert.equal(canTransition('READY', 'CANCELLED'), true);
});

test('order state machine rejects backwards, skipped and terminal transitions', () => {
  assert.equal(canTransition('PLACED', 'READY'), false);
  assert.equal(canTransition('ACCEPTED', 'PICKED_UP'), false);
  assert.equal(canTransition('PICKED_UP', 'CANCELLED'), false);
  assert.equal(canTransition('DELIVERED', 'CANCELLED'), false);
  assert.equal(canTransition('CANCELLED', 'PLACED'), false);
  assert.equal(canTransition('UNKNOWN', 'PLACED'), false);
});
