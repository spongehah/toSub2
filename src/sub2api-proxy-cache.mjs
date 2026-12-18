const REFRESH_INTERVAL_MS = 30 * 60_000;

// 每个巡检后端独立持有代理凭据，只在内存中使用。
export class Sub2ApiProxyCache {
  constructor(config, request, normalizeUrl) {
    this.config = config;
    this.request = request;
    this.normalizeUrl = normalizeUrl;
    this.entries = new Map();
    this.pending = new Map();
    this.timer = setInterval(() => this.refresh(), REFRESH_INTERVAL_MS);
    this.timer.unref();
    this.refresh();
  }

  matches(config) {
    return config.baseUrl === this.config.baseUrl && config.adminApiKey === this.config.adminApiKey
      && config.enabled === this.config.enabled;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.entries.clear();
  }

  refresh() {
    if (this.refreshing || !this.timer) return;
    // 未开启全局巡检时，单账号巡检按 ID 补查，定时只清理缓存。
    if (!this.config.enabled) {
      this.entries.clear();
      return;
    }
    this.refreshing = this.loadAll().catch(() => {
      if (this.timer) console.warn("[warn] Sub2API 代理列表刷新失败，保留已有缓存。");
    }).finally(() => { this.refreshing = null; });
  }

  async loadAll() {
    // /proxies/all 只返回活跃代理。按 ID 顺序读完所有分页后再替换，避免半份缓存。
    const entries = new Map();
    for (let page = 1; this.timer; page += 1) {
      const payload = await this.request(this.config, `/api/v1/admin/proxies?page=${page}&page_size=1000&sort_by=id&sort_order=asc`);
      const data = payload?.data ?? payload;
      const pages = Number(data?.pages ?? 1);
      if (!Array.isArray(data?.items) || !Number.isSafeInteger(pages) || pages < 1) {
        throw new Error("Sub2API 代理列表格式不正确");
      }
      for (const proxy of data.items) {
        const id = Number(proxy?.id);
        if (Number.isSafeInteger(id) && id > 0) entries.set(id, proxy);
      }
      if (page >= pages) break;
    }
    if (this.timer) this.entries = entries;
  }

  async loadOne(id) {
    try {
      // search 仅按名称模糊匹配，账号提供的是 ID，直接查询单条详情。
      const payload = await this.request(this.config, `/api/v1/admin/proxies/${id}`);
      const proxy = payload?.data ?? payload;
      if (this.timer && Number(proxy?.id) === id) this.entries.set(id, proxy);
    } catch {
      if (this.timer) console.warn("[warn] Sub2API 绑定代理查询失败，跳过该代理。");
    }
  }

  async resolve(accounts) {
    // 同一邮箱只重登一次，按巡检返回的顺序选择首个可用绑定。
    const ids = new Set(accounts.map((account) => Number(account.proxy_id ?? account.proxy?.id)));
    for (const id of ids) {
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (!this.entries.has(id) && this.refreshing) await this.refreshing;
      if (!this.timer) return null;
      if (!this.entries.has(id)) {
        // 并发单账号巡检可能共用同一个新代理。
        if (!this.pending.has(id)) {
          this.pending.set(id, this.loadOne(id).finally(() => this.pending.delete(id)));
        }
        await this.pending.get(id);
        if (!this.entries.has(id)) continue;
      }
      const url = this.proxyUrl(this.entries.get(id));
      if (url) return { id, url };
    }
    return null;
  }

  proxyUrl(proxy) {
    if (proxy.status && proxy.status !== "active") return null;
    if (proxy.is_expired || (proxy.expires_at && Number(proxy.expires_at) * 1000 <= Date.now())) return null;
    if (!/^[a-z][a-z0-9]*$/i.test(proxy.protocol)) return null;
    const port = Number(proxy.port);
    const host = String(proxy.host || "").trim();
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !host || /[\s@/?#\\]/.test(host)) return null;
    const address = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    try {
      const url = new URL(`${proxy.protocol}://${address}:${port}`);
      url.username = encodeURIComponent(proxy.username || "");
      url.password = encodeURIComponent(proxy.password || "");
      return this.normalizeUrl(url.href);
    } catch {
      return null;
    }
  }
}
