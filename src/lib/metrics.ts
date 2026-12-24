import type { FastifyInstance } from 'fastify';

const bounds = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, Number.POSITIVE_INFINITY];
const requestCounters = new Map<string, number>();
const durationHistograms = new Map<string, { count: number; sum: number; buckets: number[] }>();
const counters = new Map<string, number>();
const gauges = new Map<string, number>();

const escapeLabel = (value: string) => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
const labels = (entries: Record<string, string>) => '{' + Object.entries(entries).map(([key, value]) => key + '="' + escapeLabel(value) + '"').join(',') + '}';

function observeRequest(method: string, route: string, status: number, seconds: number) {
  const dimensions = { method, route, status: String(status) };
  const key = labels(dimensions);
  requestCounters.set(key, (requestCounters.get(key) ?? 0) + 1);
  let histogram = durationHistograms.get(key);
  if (!histogram) {
    histogram = { count: 0, sum: 0, buckets: bounds.map(() => 0) };
    durationHistograms.set(key, histogram);
  }
  histogram.count += 1;
  histogram.sum += seconds;
  bounds.forEach((bound, index) => {
    if (seconds <= bound) histogram!.buckets[index] = (histogram!.buckets[index] ?? 0) + 1;
  });
}

declare module 'fastify' {
  interface FastifyRequest { metricsStartedAt?: bigint }
}

export function registerHttpMetrics(app: FastifyInstance) {
  app.addHook('onRequest', async request => {
    request.metricsStartedAt = process.hrtime.bigint();
  });
  app.addHook('onResponse', async (request, reply) => {
    const started = request.metricsStartedAt;
    if (!started) return;
    const seconds = Number(process.hrtime.bigint() - started) / 1_000_000_000;
    observeRequest(request.method, request.routeOptions.url ?? 'unmatched', reply.statusCode, seconds);
  });
}

export function incrementCounter(name: 'tomato_rider_location_ingest_total' | 'tomato_dispatch_offer_created_total' | 'tomato_dispatch_no_available_rider_total') {
  counters.set(name, (counters.get(name) ?? 0) + 1);
}

export function incrementGauge(name: 'tomato_sse_connections', amount: 1 | -1) {
  gauges.set(name, Math.max(0, (gauges.get(name) ?? 0) + amount));
}

export async function renderMetrics() {
  const lines: string[] = [
    '# HELP tomato_http_requests_total Total HTTP requests by method, route and status.',
    '# TYPE tomato_http_requests_total counter'
  ];
  for (const [key, value] of requestCounters) lines.push('tomato_http_requests_total' + key + ' ' + value);

  lines.push('# HELP tomato_http_request_duration_seconds HTTP request duration.', '# TYPE tomato_http_request_duration_seconds histogram');
  for (const [key, value] of durationHistograms) {
    bounds.forEach((bound, index) => {
      const le = Number.isFinite(bound) ? String(bound) : '+Inf';
      const bucketLabels = key === '{}' ? '{le="' + le + '"}' : key.slice(0, -1) + ',le="' + le + '"}';
      lines.push('tomato_http_request_duration_seconds_bucket' + bucketLabels + ' ' + (value.buckets[index] ?? 0));
    });
    lines.push('tomato_http_request_duration_seconds_sum' + key + ' ' + value.sum);
    lines.push('tomato_http_request_duration_seconds_count' + key + ' ' + value.count);
  }

  lines.push('# TYPE tomato_sse_connections gauge', 'tomato_sse_connections ' + (gauges.get('tomato_sse_connections') ?? 0));
  for (const [name, value] of counters) lines.push('# TYPE ' + name + ' counter', name + ' ' + value);

  const { dispatchQueue, offerExpiryQueue } = await import('../modules/dispatch/queue.js');
  const { locationPersistenceQueue } = await import('../modules/riders/location-queue.js');
  const queues = [
    ['dispatch', dispatchQueue],
    ['offer_expiry', offerExpiryQueue],
    ['location_persistence', locationPersistenceQueue]
  ] as const;
  lines.push('# TYPE tomato_queue_jobs gauge');
  for (const [name, queue] of queues) {
    const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed');
    for (const state of ['waiting', 'active', 'delayed', 'failed'] as const) {
      lines.push('tomato_queue_jobs' + labels({ queue: name, state }) + ' ' + (counts[state] ?? 0));
    }
  }
  return lines.join('\n') + '\n';
}