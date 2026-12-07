import assert from "node:assert/strict";
import { ProxyPool, PROXY_POOL_INTERVAL_MS } from "../src/proxy-pool.mjs";

const normalizeUrl = (value) => new URL(value).toString();
const deferred = () => {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
};
const success = { ok: true, exitIp: "203.0.113.7", exitLoc: "SG", exitColo: "SIN" };

// Enforce bounded parallelism while completing every IP, including failures.
let active = 0;
let peak = 0;
let persisted = 0;
const waiting = [];
const pool = new ProxyPool({ normalizeUrl, concurrency: 2, persist: async () => { persisted += 1; }, checkProxy: async (url) => {
  active += 1;
  peak = Math.max(peak, active);
  const gate = deferred();
  waiting.push(gate);
  await gate.promise;
  active -= 1;
  if (url.includes("bad")) throw new Error("connection refused");
  return success;
} });
pool.replace(["http://one.example", "http://two.example", "http://bad.example"].map((proxyUrl) => ({ proxyUrl })));
const concurrent = pool.check(undefined, "automatic");
assert.equal(waiting.length, 2);
assert.ok(pool.snapshot().every((entry) => entry.checking));
waiting[0].resolve();
waiting[1].resolve();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(waiting.length, 3);
waiting[2].resolve();
await concurrent;
assert.equal(peak, 2);
assert.equal(persisted, 3);
assert.deepEqual(pool.snapshot().map((entry) => entry.status), ["available", "available", "unavailable"]);
assert.equal(pool.snapshot()[2].error, "connection refused");
assert.deepEqual(pool.availableUrls(), ["http://one.example/", "http://two.example/"]);
await pool.stop();

// Manual all-IP checks use the default five slots; a per-IP check leaves other entries untouched.
const manualGates = [];
const manualUrls = [];
let manualActive = 0;
let manualPeak = 0;
const manualPool = new ProxyPool({ normalizeUrl, persist: async () => {}, checkProxy: async (url) => {
  manualUrls.push(url);
  manualActive += 1;
  manualPeak = Math.max(manualPeak, manualActive);
  const gate = deferred();
  manualGates.push(gate);
  await gate.promise;
  manualActive -= 1;
  return success;
} });
manualPool.replace(Array.from({ length: 7 }, (_, index) => ({ proxyUrl: `http://manual-${index}.example` })));
const allManual = manualPool.check();
assert.equal(manualUrls.length, 5, "manual detection must immediately start five concurrent IP checks");
for (const gate of manualGates) gate.resolve();
await new Promise((resolve) => setImmediate(resolve));
assert.equal(manualUrls.length, 7, "remaining IPs must start when slots become available");
for (const gate of manualGates) gate.resolve();
await allManual;
assert.equal(manualPeak, 5);
assert.equal(new Set(manualUrls).size, 7);
assert.ok(manualPool.snapshot().every((entry) => entry.status === "available" && entry.source === "manual"));
const beforeSingle = manualPool.snapshot();
manualUrls.length = 0;
const selectedId = beforeSingle[2].id;
const oneManual = manualPool.check([selectedId]);
assert.deepEqual(manualUrls, [beforeSingle[2].proxyUrl]);
assert.deepEqual(manualPool.snapshot().filter((entry) => entry.id !== selectedId), beforeSingle.filter((entry) => entry.id !== selectedId));
manualGates.at(-1).resolve();
await oneManual;
assert.deepEqual(manualPool.snapshot().filter((entry) => entry.id !== selectedId), beforeSingle.filter((entry) => entry.id !== selectedId));
await manualPool.stop();

// A newer manual check wins even when an earlier automatic check finishes later.
const oldResult = deferred();
let calls = 0;
const racing = new ProxyPool({ normalizeUrl, persist: async () => {}, checkProxy: async () => ++calls === 1 ? oldResult.promise : success });
racing.replace([{ proxyUrl: "http://race.example" }]);
const automatic = racing.check(undefined, "automatic");
await racing.check(undefined, "automatic");
assert.equal(calls, 1, "overlapping automatic rounds must not duplicate active checks");
await racing.check(undefined, "manual");
oldResult.resolve({ ok: false, error: "stale automatic failure" });
await automatic;
assert.equal(racing.snapshot()[0].status, "available");
assert.equal(racing.snapshot()[0].source, "manual");
assert.equal(racing.snapshot()[0].error, null);
await racing.stop();

// Replacing an address invalidates pending results and does not accept client health flags.
const stale = deferred();
const edited = new ProxyPool({ normalizeUrl, persist: async () => {}, checkProxy: async () => stale.promise });
edited.replace([{ proxyUrl: "http://old.example" }]);
const oldId = edited.snapshot()[0].id;
const oldCheck = edited.check();
edited.replace([{ id: oldId, proxyUrl: "http://new.example", status: "available" }]);
assert.equal(edited.snapshot()[0].status, "unknown");
stale.resolve(success);
await oldCheck;
assert.equal(edited.snapshot()[0].proxyUrl, "http://new.example/");
assert.equal(edited.snapshot()[0].status, "unknown");
assert.equal(edited.snapshot()[0].checkedAt, null);
await edited.stop();

// Shutdown aborts active work, resolves queued checks, and prevents late persistence.
let aborted = false;
let shutdownPersisted = false;
const stopping = new ProxyPool({ normalizeUrl, concurrency: 1, persist: async () => { shutdownPersisted = true; }, checkProxy: async (url, signal) => new Promise((resolve) => {
  signal.addEventListener("abort", () => { aborted = true; resolve(success); }, { once: true });
}) });
stopping.replace([{ proxyUrl: "http://active.example" }, { proxyUrl: "http://queued.example" }]);
const interrupted = stopping.check();
await stopping.stop();
await interrupted;
assert.equal(aborted, true);
assert.equal(shutdownPersisted, false);
assert.ok(stopping.snapshot().every((entry) => !entry.checking && entry.checkedAt === null));

// The production schedule starts immediately and repeats every thirty minutes.
const realSetInterval = globalThis.setInterval;
const realClearInterval = globalThis.clearInterval;
let intervalCallback;
let configuredInterval;
let scheduledChecks = 0;
let cleared = false;
globalThis.setInterval = (callback, interval) => { intervalCallback = callback; configuredInterval = interval; return { unref() {} }; };
globalThis.clearInterval = () => { cleared = true; };
try {
  const scheduled = new ProxyPool({ normalizeUrl, persist: async () => {}, checkProxy: async () => { scheduledChecks += 1; return success; } });
  scheduled.replace([{ proxyUrl: "http://scheduled.example" }]);
  scheduled.start();
  await Promise.all([...scheduled.pending]);
  assert.equal(configuredInterval, 30 * 60_000);
  assert.equal(configuredInterval, PROXY_POOL_INTERVAL_MS);
  assert.equal(scheduledChecks, 1);
  intervalCallback();
  await Promise.all([...scheduled.pending]);
  assert.equal(scheduledChecks, 2);
  assert.equal(scheduled.snapshot()[0].source, "automatic");
  await scheduled.stop();
  assert.equal(cleared, true);
  assert.equal(scheduled.nextCheckAt, null);
} finally {
  globalThis.setInterval = realSetInterval;
  globalThis.clearInterval = realClearInterval;
}

console.log("proxy pool tests passed");
