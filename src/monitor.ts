// Webhook delivery watchdog. GitHub does not retry failed deliveries on its own, so a
// cron run looks at recent deliveries, redelivers the ones that failed for transient
// reasons and records a health summary for the /status endpoint.

export type Delivery = { id: number; guid: string; deliveredAt: number; statusCode: number };

export interface DeliveryPort {
  // Deliveries newest first, at least back to `since` unless `truncated`.
  listDeliveries(since: number): Promise<{ deliveries: Delivery[]; truncated: boolean }>;
  redeliver(id: number): Promise<void>;
}

export type Health = {
  checkedAt: number;
  ok: boolean;
  error?: string;
  deliveries: number; // distinct deliveries (guids) in the window
  failed: number; // guids whose latest attempt failed
  redelivered: number; // redeliveries requested by this run
  gaveUp: number; // failed and not retried: attempts used up or a non-transient status
  badSignature: number; // 401: the webhook secret on GitHub and on the Worker differ
  truncated: boolean;
  lastSuccessAt?: number;
};

export type MonitorOptions = { windowMs: number; maxAttempts: number; maxRedeliveriesPerRun: number; staleMs: number };

export const MONITOR: MonitorOptions = {
  windowMs: 60 * 60_000,
  maxAttempts: 3,
  maxRedeliveriesPerRun: 20,
  staleMs: 25 * 60_000, // the cron runs every 10 minutes
};

const transient = (code: number) => code === 0 || code === 429 || code >= 500;
const succeeded = (code: number) => code >= 200 && code < 300;

export async function checkDeliveries(port: DeliveryPort, now: number, prev?: Health, opts: MonitorOptions = MONITOR): Promise<Health> {
  const since = now - opts.windowMs;
  const { deliveries, truncated } = await port.listDeliveries(since);

  const byGuid = new Map<string, Delivery[]>();
  for (const d of deliveries) {
    if (d.deliveredAt < since) continue;
    byGuid.set(d.guid, [...(byGuid.get(d.guid) ?? []), d]);
  }

  const h: Health = {
    checkedAt: now,
    ok: true,
    deliveries: byGuid.size,
    failed: 0,
    redelivered: 0,
    gaveUp: 0,
    badSignature: 0,
    truncated,
    lastSuccessAt: prev?.lastSuccessAt,
  };

  for (const attempts of byGuid.values()) {
    attempts.sort((a, b) => a.deliveredAt - b.deliveredAt);
    const ok = attempts.filter((a) => succeeded(a.statusCode));
    if (ok.length) {
      h.lastSuccessAt = Math.max(h.lastSuccessAt ?? 0, ...ok.map((a) => a.deliveredAt));
      continue;
    }
    const latest = attempts[attempts.length - 1]!;
    h.failed++;
    if (latest.statusCode === 401) h.badSignature++;
    else if (!transient(latest.statusCode) || attempts.length >= opts.maxAttempts) h.gaveUp++;
    else if (h.redelivered < opts.maxRedeliveriesPerRun) {
      await port.redeliver(latest.id);
      h.redelivered++;
    }
  }

  h.ok = h.gaveUp === 0 && h.badSignature === 0;
  return h;
}

export function healthy(h: Health | undefined, now: number, opts: MonitorOptions = MONITOR): boolean {
  return !!h && h.ok && !h.error && now - h.checkedAt < opts.staleMs;
}
