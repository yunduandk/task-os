type CounterKey = string;

const counters = new Map<CounterKey, number>();
const gauges = new Map<string, number>();

export function incCounter(name: string, labels?: Record<string, string>, by = 1) {
  const key = labels ? `${name}{${Object.entries(labels).sort().map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',')}}` : name;
  counters.set(key, (counters.get(key) ?? 0) + by);
}

export function setGauge(name: string, value: number, labels?: Record<string, string>) {
  const key = labels ? `${name}{${Object.entries(labels).sort().map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(',')}}` : name;
  gauges.set(key, value);
}

export function snapshotMetrics() {
  const c: Record<string, number> = {};
  const g: Record<string, number> = {};
  for (const [k, v] of counters) c[k] = v;
  for (const [k, v] of gauges) g[k] = v;
  return { counters: c, gauges: g, updated_at: new Date().toISOString() };
}

