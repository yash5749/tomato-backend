import http from 'k6/http';
import { check, sleep } from 'k6';

const baseUrl = __ENV.API_BASE_URL;
const riderActorsJson = __ENV.RIDER_ACTORS_FILE ? open(__ENV.RIDER_ACTORS_FILE) : (__ENV.RIDER_ACTORS_JSON || '[]');
const riders = JSON.parse(riderActorsJson);
if (!baseUrl) throw new Error('API_BASE_URL is required');
if (!Array.isArray(riders) || riders.length === 0) {
  throw new Error('RIDER_ACTORS_JSON must be a JSON array of { id, token, lat, lng } rider actors');
}

export const options = {
  scenarios: {
    rider_location_pings: {
      executor: 'constant-vus',
      vus: Number(__ENV.VUS || Math.min(riders.length, 1000)),
      duration: __ENV.DURATION || '10m',
      gracefulStop: '10s'
    }
  },
  thresholds: {
    http_req_failed: ['rate<0.001'],
    http_req_duration: ['p(95)<250', 'p(99)<500']
  }
};

export default function () {
  const rider = riders[(__VU - 1) % riders.length];
  const angle = (__ITER * 0.035) + (__VU * 0.17);
  const lat = Number(rider.lat) + Math.cos(angle) * 0.001;
  const lng = Number(rider.lng) + Math.sin(angle) * 0.001;
  const response = http.post(
    `${baseUrl}/api/riders/${rider.id}/location`,
    JSON.stringify({ lat, lng, speedMps: 4.2, heading: (angle * 180 / Math.PI + 360) % 360 }),
    { headers: { Authorization: `Bearer ${rider.token}`, 'Content-Type': 'application/json' } }
  );
  check(response, { 'location ping accepted': r => r.status === 200 });
  sleep(Number(__ENV.PING_INTERVAL_SECONDS || 5));
}
