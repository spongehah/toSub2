import { randomUUID } from "node:crypto";

export const PROXY_POOL_INTERVAL_MS = 30 * 60_000;
export const PROXY_POOL_CONCURRENCY = 5;

export class ProxyPool {
  constructor({ normalizeUrl, checkProxy, persist, intervalMs = PROXY_POOL_INTERVAL_MS, concurrency = PROXY_POOL_CONCURRENCY }) {
    this.normalizeUrl = normalizeUrl;
    this.checkProxy = checkProxy;
    this.persist = persist;
    this.intervalMs = intervalMs;
    this.concurrency = concurrency;
    this.entries = [];
    this.sequence = 0;
    this.checks = new Map();
    this.queue = [];
    this.active = new Set();
    this.pending = new Set();
    this.timer = null;
    this.nextCheckAt = null;
    this.stopped = false;
  }

  replace(values, { restore = false } = {}) {
    if (!Array.isArray(values)) throw Object.assign(new Error("代理列表格式不正确"), { status: 400 });
    const seenUrls = new Set();
    const seenIds = new Set();
    const changed = [];
    const entries = [];
    for (const value of values) {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw Object.assign(new Error("代理配置格式不正确"), { status: 400 });
      }
      const proxyUrl = this.normalizeUrl(value?.proxyUrl);
      if (!proxyUrl) throw Object.assign(new Error("请填写代理地址"), { status: 400 });
      if (seenUrls.has(proxyUrl)) continue;
      seenUrls.add(proxyUrl);
      const previous = this.entries.find((entry) => entry.id === value.id)
        || this.entries.find((entry) => entry.proxyUrl === proxyUrl);
      let id = previous?.id || (restore && typeof value.id === "string" && value.id ? value.id : randomUUID());
      if (seenIds.has(id)) id = randomUUID();
      seenIds.add(id);
      if (previous?.proxyUrl === proxyUrl) {
        entries.push(previous);
        continue;
      }
      const entry = {
        id, proxyUrl, status: "unknown", checkedAt: null, source: null,
        exitIp: null, exitLoc: null, exitColo: null, error: null, exitIpError: null,
      };
      if (restore) {
        entry.status = ["available", "unavailable"].includes(value.status) ? value.status : "unknown";
        entry.checkedAt = typeof value.checkedAt === "string" ? value.checkedAt : null;
        entry.source = ["automatic", "manual"].includes(value.source) ? value.source : null;
        for (const key of ["exitIp", "exitLoc", "exitColo", "error", "exitIpError"]) {
          entry[key] = typeof value[key] === "string" ? value[key] : null;
        }
      }
      entries.push(entry);
      changed.push(id);
    }
    // 地址变化或删除后使旧检测失效，避免旧结果污染新配置。
    for (const entry of this.entries) {
      if (!entries.includes(entry)) {
        this.checks.delete(entry.id);
        for (const work of this.active) if (work.entry === entry) work.controller.abort();
      }
    }
    this.entries = entries;
    return changed;
  }

  snapshot() {
    return this.entries.map((entry) => ({ ...entry, checking: Boolean(this.checks.get(entry.id)?.checking) }));
  }

  storedEntries() {
    return this.entries.map((entry) => ({ ...entry }));
  }

  availableUrls() {
    return this.entries.filter((entry) => entry.status === "available").map((entry) => entry.proxyUrl);
  }

  check(ids, source = "manual") {
    if (this.stopped) return Promise.resolve();
    const selected = ids === undefined ? this.entries : this.entries.filter((entry) => ids.includes(entry.id));
    const work = selected.filter((entry) => source !== "automatic" || !this.checks.get(entry.id)?.checking).map((entry) => {
      const sequence = ++this.sequence;
      this.checks.set(entry.id, { sequence, checking: true });
      return new Promise((resolve) => {
        this.queue.push({ entry, sequence, source, resolve, controller: new AbortController() });
      });
    });
    const promise = Promise.all(work).then(() => undefined);
    this.pending.add(promise);
    void promise.finally(() => this.pending.delete(promise));
    this.drain();
    return promise;
  }

  drain() {
    while (!this.stopped && this.active.size < this.concurrency && this.queue.length) {
      const work = this.queue.shift();
      if (!this.isCurrent(work)) {
        work.resolve();
        continue;
      }
      this.active.add(work);
      void this.run(work).finally(() => {
        this.active.delete(work);
        work.resolve();
        this.drain();
      });
    }
  }

  isCurrent(work) {
    return this.entries.includes(work.entry) && this.checks.get(work.entry.id)?.sequence === work.sequence;
  }

  async run(work) {
    let result;
    try {
      result = await this.checkProxy(work.entry.proxyUrl, work.controller.signal);
    } catch (error) {
      result = { ok: false, error: String(error?.message || error) };
    }
    if (this.stopped || !this.isCurrent(work)) return;
    Object.assign(work.entry, {
      status: result.ok ? "available" : "unavailable",
      checkedAt: new Date().toISOString(), source: work.source,
      exitIp: result.exitIp || null, exitLoc: result.exitLoc || null, exitColo: result.exitColo || null,
      error: result.ok ? null : result.error || result.message || "检测失败",
      exitIpError: result.exitIpError || null,
    });
    this.checks.set(work.entry.id, { sequence: work.sequence, checking: false });
    try {
      await this.persist();
    } catch {
      // 内存状态仍可使用；持久化失败由调用方记录，不影响其他代理检测。
    }
  }

  start() {
    if (this.timer || this.stopped) return;
    void this.check(undefined, "automatic");
    this.nextCheckAt = new Date(Date.now() + this.intervalMs).toISOString();
    this.timer = setInterval(() => {
      this.nextCheckAt = new Date(Date.now() + this.intervalMs).toISOString();
      void this.check(undefined, "automatic");
    }, this.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = null;
    this.nextCheckAt = null;
    for (const work of this.queue.splice(0)) work.resolve();
    for (const work of this.active) work.controller.abort();
    await Promise.allSettled([...this.pending]);
    this.checks.clear();
  }
}
