import assert from "node:assert/strict";
import { test } from "node:test";
import { checkDeliveries, healthy, MONITOR, type Delivery, type DeliveryPort } from "../src/monitor.ts";

const NOW = Date.parse("2026-12-15T12:00:00Z");
const min = 60_000;

function port(deliveries: Delivery[], truncated = false) {
  const redelivered: number[] = [];
  const p: DeliveryPort = {
    listDeliveries: async () => ({ deliveries: [...deliveries].sort((a, b) => b.deliveredAt - a.deliveredAt), truncated }),
    redeliver: async (id) => {
      redelivered.push(id);
    },
  };
  return { p, redelivered };
}

const d = (id: number, guid: string, agoMin: number, statusCode: number): Delivery => ({ id, guid, deliveredAt: NOW - agoMin * min, statusCode });

test("all delivered: healthy, nothing redelivered", async () => {
  const { p, redelivered } = port([d(1, "a", 5, 202), d(2, "b", 3, 204)]);
  const h = await checkDeliveries(p, NOW);
  assert.equal(h.ok, true);
  assert.equal(h.deliveries, 2);
  assert.equal(h.lastSuccessAt, NOW - 3 * min);
  assert.deepEqual(redelivered, []);
  assert.equal(healthy(h, NOW), true);
});

test("transient failure is redelivered once per run, still healthy", async () => {
  const { p, redelivered } = port([d(1, "a", 5, 500), d(2, "b", 4, 0), d(3, "c", 3, 202)]);
  const h = await checkDeliveries(p, NOW);
  assert.deepEqual(redelivered.sort(), [1, 2]);
  assert.equal(h.failed, 2);
  assert.equal(h.redelivered, 2);
  assert.equal(h.ok, true);
});

test("a later successful attempt clears the failure", async () => {
  const { p, redelivered } = port([d(1, "a", 20, 502), d(2, "a", 10, 202)]);
  const h = await checkDeliveries(p, NOW);
  assert.equal(h.failed, 0);
  assert.deepEqual(redelivered, []);
});

test("gives up after max attempts and reports unhealthy", async () => {
  const { p, redelivered } = port([d(1, "a", 30, 500), d(2, "a", 20, 500), d(3, "a", 10, 500)]);
  const h = await checkDeliveries(p, NOW);
  assert.deepEqual(redelivered, []);
  assert.equal(h.gaveUp, 1);
  assert.equal(h.ok, false);
  assert.equal(healthy(h, NOW), false);
});

test("401 means a secret mismatch: no redelivery, unhealthy", async () => {
  const { p, redelivered } = port([d(1, "a", 5, 401)]);
  const h = await checkDeliveries(p, NOW);
  assert.deepEqual(redelivered, []);
  assert.equal(h.badSignature, 1);
  assert.equal(h.ok, false);
});

test("non-transient 4xx is not retried", async () => {
  const { p, redelivered } = port([d(1, "a", 5, 404)]);
  const h = await checkDeliveries(p, NOW);
  assert.deepEqual(redelivered, []);
  assert.equal(h.gaveUp, 1);
});

test("deliveries outside the window are ignored", async () => {
  const { p, redelivered } = port([d(1, "a", 90, 500)]);
  const h = await checkDeliveries(p, NOW);
  assert.equal(h.deliveries, 0);
  assert.deepEqual(redelivered, []);
  assert.equal(h.ok, true);
});

test("redeliveries per run are capped", async () => {
  const many = Array.from({ length: 30 }, (_, i) => d(i + 1, `g${i}`, 5, 503));
  const { p, redelivered } = port(many);
  const h = await checkDeliveries(p, NOW);
  assert.equal(redelivered.length, MONITOR.maxRedeliveriesPerRun);
  assert.equal(h.failed, 30);
});

test("keeps the previous last success when the window is empty", async () => {
  const { p } = port([]);
  const h = await checkDeliveries(p, NOW, { checkedAt: NOW - 10 * min, ok: true, deliveries: 0, failed: 0, redelivered: 0, gaveUp: 0, badSignature: 0, truncated: false, lastSuccessAt: NOW - 120 * min });
  assert.equal(h.lastSuccessAt, NOW - 120 * min);
});

test("stale or errored health is not healthy", () => {
  const base = { checkedAt: NOW, ok: true, deliveries: 0, failed: 0, redelivered: 0, gaveUp: 0, badSignature: 0, truncated: false };
  assert.equal(healthy(undefined, NOW), false);
  assert.equal(healthy(base, NOW + 30 * min), false);
  assert.equal(healthy({ ...base, error: "boom" }, NOW), false);
});
