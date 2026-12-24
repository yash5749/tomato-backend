import test from 'node:test';
import assert from 'node:assert/strict';
import { haversineKm, estimateEtaMinutes } from '../src/lib/geo.js';

test('haversine distance is zero for identical points and plausible for nearby points', () => {
  assert.equal(haversineKm(28.6139, 77.209, 28.6139, 77.209), 0);
  const distance = haversineKm(28.6139, 77.209, 28.6239, 77.209);
  assert.ok(distance > 1 && distance < 1.2);
});

test('ETA is positive and falls when rider speed increases', () => {
  const slow = estimateEtaMinutes(4, 2);
  const fast = estimateEtaMinutes(4, 8);
  assert.ok(slow > fast);
  assert.ok(fast >= 1);
});
