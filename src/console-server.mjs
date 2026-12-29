#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { createServer as createViteServer } from "vite";
import { createCredentialStore } from "./credential-store.mjs";
import { ProxyPool } from "./proxy-pool.mjs";
import {
  fetchMailboxOtpCandidates,
  filterMailboxOtpCandidatesByRequestTime,
  validateMailApiUrl,
} from "./mail-otp.mjs";
import { createSmsProvider, publicSmsProviderDefinitions } from "./sms-providers.mjs";
import { DirectTlsProfileProbe, formatProxyHostPort, proxySupportsSessionRotation, TlsFingerprintTransport } from "./tls-transport.mjs";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4399;
const DEFAULT_TLS_PROFILE = "chrome150";
const MAX_BATCH_JOBS = 500;
const MAX_PROXY_RISK_RETRIES = 10;
const MAX_PROXY_CONNECTION_FAILURES = 20;
const MAX_NETWORK_RETRIES = 3;
const MAX_JOB_PROXIES = 5;
const PROXY_CONNECTION_RETRY_BASE_MS = Math.max(1, Number(process.env.PROXY_CONNECTION_RETRY_BASE_MS || 1_000));
const PROXY_CONNECTION_RETRY_MAX_MS = 15_000;
const PAGE_SIZE = 100;
const PAGE_SIZE_OPTIONS = new Set([20, 50, 100, 200, 500]);
const MAX_LOG_CHARS = 80_000;
const JOB_META_FILENAME = "job-meta.json";
const LOGIN_CHECKPOINT_FILENAME = "login-checkpoint.json";
const TOTP_SETUP_RESULT_FILENAME = "totp-setup-result.json";
const PASSWORD_ADD_RESULT_FILENAME = "password-add-result.json";
const SUB2API_MONITOR_FILENAME = "sub2api-monitor.json";
const DEFAULT_SUB2API_MONITOR_INTERVAL_MINUTES = 5;
const MIN_SUB2API_MONITOR_INTERVAL_MINUTES = 1;
const MAX_SUB2API_MONITOR_INTERVAL_MINUTES = 1440;
const SUB2API_MONITOR_INTERVAL_MS = readDurationEnv("SUB2API_MONITOR_INTERVAL_MS", DEFAULT_SUB2API_MONITOR_INTERVAL_MINUTES * 60_000, 1_000);
const SUB2API_AUTO_REPAIR_COOLDOWN_MS = readDurationEnv("SUB2API_AUTO_REPAIR_COOLDOWN_MS", 5 * 60_000, 0);
const MAIL_POLL_INTERVAL_MS = readDurationEnv("MAIL_POLL_INTERVAL_MS", 2_500, 50);
const MAIL_POLL_ROUND_TIMEOUT_MS = readDurationEnv("MAIL_POLL_ROUND_TIMEOUT_MS", 30_000, 200);
const MAIL_POLL_TIMEOUT_MS = readDurationEnv("MAIL_POLL_TIMEOUT_MS", 60_000, 400);
const MAIL_FETCH_TIMEOUT_MS = 30_000;
const MAIL_POLL_MAX_RESENDS = 1;
const INPUT_WAIT_TIMEOUT_MS = readDurationEnv("INPUT_WAIT_TIMEOUT_MS", 60_000, 1_000);
const INPUT_WAIT_STATUSES = new Set(["email_otp", "password", "mfa_otp", "totp_setup_otp", "phone", "phone_otp"]);
const MAX_MAIL_REQUEST_BODY_BYTES = 64 * 1024;
const MAX_MAIL_REQUEST_HEADERS = 64;
const FORBIDDEN_MAIL_REQUEST_HEADERS = new Set([
  "connection",
  "content-length",
  "host",
  "keep-alive",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);
const SMS_POLL_INTERVAL_MS = Number(process.env.SMS_POLL_INTERVAL_MS || process.env.LUBAN_SMS_POLL_INTERVAL_MS || 3_000);
const SMS_POLL_TIMEOUT_MS = Number(process.env.SMS_POLL_TIMEOUT_MS || process.env.LUBAN_SMS_POLL_TIMEOUT_MS || 10 * 60_000);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TOOL_ROOT = path.resolve(__dirname, "..");
loadEnvFile(path.join(TOOL_ROOT, ".env"));
// 并发上限在加载 .env 后读取；未配置或无效时保持默认 20。
const configuredMaxActiveJobs = Number(process.env.ONBOARDING_MAX_ACTIVE_JOBS);
const MAX_ACTIVE_JOBS = Number.isSafeInteger(configuredMaxActiveJobs) && configuredMaxActiveJobs > 0
  ? configuredMaxActiveJobs
  : 20;
const WEB_ROOT = path.join(TOOL_ROOT, "web");
const PROTOCOL_SCRIPT = path.resolve(process.env.ONBOARDING_PROTOCOL_SCRIPT || path.join(__dirname, "protocol-login.mjs"));
const WORKSPACE_ROOT = TOOL_ROOT;
const OUTPUT_ROOT = path.resolve(
  process.env.ONBOARDING_OUTPUT_ROOT || path.join(WORKSPACE_ROOT, "tmp", "chatgpt-onboarding-console"),
);
const SUB2API_MONITOR_PATH = path.join(OUTPUT_ROOT, SUB2API_MONITOR_FILENAME);
const CONSOLE_SETTINGS_FILENAME = "console-settings.json";
const CONSOLE_SETTINGS_PATH = path.join(OUTPUT_ROOT, CONSOLE_SETTINGS_FILENAME);
const CONSOLE_API_KEY_FILENAME = "console-api-key.json";
const CONSOLE_API_KEY_PATH = path.join(OUTPUT_ROOT, CONSOLE_API_KEY_FILENAME);
const TLS_PROFILE_SETTING_FILENAME = "tls-profile.json";
const TLS_PROFILE_SETTING_PATH = path.join(OUTPUT_ROOT, TLS_PROFILE_SETTING_FILENAME);
let tlsProfileSetting = null;
const credentialStore = createCredentialStore();
const consoleToken = crypto.randomBytes(24).toString("base64url");
const CONSOLE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const consolePassword = readConsolePassword(process.argv, process.env);
const consoleSessions = new Map();
const jobs = new Map();
const latestJobByEmail = new Map();
// 已删除任务的 ID 墓碑：防止运行中子进程回写输出文件后，目录同步把任务重新导入
const deletedJobIds = new Set();
const customSmsPoolPositions = new Map();
const emailJobLocks = new Map();
let outputSyncPromise = null;
let lastOutputSyncAt = 0;
let shuttingDown = false;
let queueSchedulingPaused = false;
let shutdownPromise = null;
let sub2ApiMonitorConfig = null;
let sub2ApiMonitorTimer = null;
let sub2ApiMonitorPromise = null;
let sub2ApiMonitorRun = 0;
let mailRequestConfig = { method: "GET", url: null, headers: {} };
const consoleSettings = {
  accountProxyUrl: "",
  smsSettings: null,
  mailRequestConfig: null,
};
let settingsWritePromise = Promise.resolve();
const proxyPool = new ProxyPool({
  normalizeUrl: normalizeProxyUrl,
  checkProxy: checkPoolProxy,
  persist: () => persistConsoleSettings().catch((error) => {
    console.warn(`[warn] 代理检测结果无法保存：${sanitizeLog(error.message)}`);
    throw error;
  }),
});
let consoleApiKey = "";
const sub2ApiRequestControllers = new Set();
const sub2ApiRequestPromises = new Set();
const sub2ApiAutoRepairPromises = new Set();
const directTlsProfileProbe = new DirectTlsProfileProbe({
  explicitProfile: process.env.TOSUB2_TLS_PROFILE,
  validationUrl: `${String(process.env.CHATGPT_BASE || "https://chatgpt.com").replace(/\/$/, "")}/`,
});
const sub2ApiMonitorState = {
  running: false,
  lastCheckAt: null,
  nextCheckAt: null,
  lastError: null,
  lastResult: null,
};

const hostArg = process.argv.find((item) => item.startsWith("--host="));
const hostIndex = process.argv.indexOf("--host");
const requestedHost = String(
  hostArg?.slice("--host=".length)
    || (hostIndex >= 0 ? process.argv[hostIndex + 1] : "")
    || process.env.ONBOARDING_HOST
    || DEFAULT_HOST,
).trim();
const portArg = process.argv.find((item) => item.startsWith("--port="));
const portIndex = process.argv.indexOf("--port");
const requestedPort = Number(
  portArg?.slice("--port=".length)
    || (portIndex >= 0 ? process.argv[portIndex + 1] : "")
    || process.env.ONBOARDING_PORT
    || DEFAULT_PORT,
);
const hmrPort = requestedPort <= 45_535 ? requestedPort + 20_000 : requestedPort - 20_000;

if (!requestedHost || requestedHost.startsWith("--")) {
  throw new Error("--host must be a valid hostname or IP address");
}

if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
  throw new Error("--port must be an integer between 1 and 65535");
}

await fsPromises.mkdir(OUTPUT_ROOT, { recursive: true });
await loadTlsProfileConfiguration();
await loadConsoleApiKey();
await loadConsoleSettings();
await loadSub2ApiMonitorConfiguration();
await syncCompletedOutputs(true);
scheduleQueuedJobs();
scheduleSub2ApiMonitor();

const vite = await createViteServer({
  root: WEB_ROOT,
  configFile: false,
  appType: "spa",
  plugins: [react()],
  server: {
    middlewareMode: true,
    allowedHosts: true,
    hmr: { port: hmrPort, clientPort: hmrPort },
    fs: {
      strict: true,
      deny: [".env", ".env.*", "*.pem", "*.key"],
    },
  },
});

const server = http.createServer(async (req, res) => {
  try {
    enforceUtf8ContentType(res);
    const requestUrl = new URL(req.url || "/", `http://${req.headers.host || `${requestedHost}:${requestedPort}`}`);
    if (requestUrl.pathname.startsWith("/api/")) {
      await handleApi(req, res, requestUrl);
      return;
    }
    vite.middlewares(req, res, (error) => {
      if (error) sendJson(res, 500, { error: error.message || "Page rendering failed" });
    });
  } catch (error) {
    sendJson(res, error.status || 500, { error: error.message || "Internal server error" });
  }
});

function enforceUtf8ContentType(res) {
  const setHeader = res.setHeader;
  res.setHeader = function setUtf8Header(name, value) {
    if (String(name).toLowerCase() === "content-type") {
      value = addUtf8Charset(value);
    }
    return setHeader.call(this, name, value);
  };
}

function addUtf8Charset(value) {
  if (typeof value !== "string" || /;\s*charset=/i.test(value)) return value;
  if (/^(?:text\/(?:html|css|javascript|plain)|application\/(?:javascript|json))(?:\s*;|$)/i.test(value)) {
    return `${value}; charset=utf-8`;
  }
  return value;
}

server.listen(requestedPort, requestedHost, () => {
  const urls = getConsoleUrls(requestedHost, requestedPort);
  console.log(`[ok] ChatGPT onboarding console: ${urls[0]}`);
  for (const url of urls.slice(1)) console.log(`[ok] LAN access: ${url}`);
  console.log(`[info] Output directory: ${OUTPUT_ROOT}`);
  if (consolePassword) {
    console.log("[note] Console password is enabled. Open the page and sign in before using the console.");
  } else if (isWildcardHost(requestedHost)) {
    console.log("[note] LAN access is enabled without authentication. Set CONSOLE_PASSWORD before exposing this server.");
  } else {
    console.log("[note] This server only listens on the configured host. Keep downloaded OAuth files private.");
  }
});

function isWildcardHost(host) {
  return host === "0.0.0.0" || host === "::";
}

function getConsoleUrls(host, port) {
  if (!isWildcardHost(host)) return [`http://${host}:${port}`];
  const addresses = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries || [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address);
  return [
    `http://127.0.0.1:${port}`,
    ...[...new Set(addresses)].map((address) => `http://${address}:${port}`),
  ];
}

async function handleApi(req, res, requestUrl) {
  if (req.method === "GET" && requestUrl.pathname === "/api/bootstrap") {
    const session = readConsoleSession(req);
    sendJson(res, 200, {
      authRequired: Boolean(consolePassword),
      authenticated: !consolePassword || Boolean(session),
      ...(session || !consolePassword ? { token: consoleToken, features: consoleFeatures() } : {}),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/login") {
    if (!consolePassword) {
      sendJson(res, 200, { token: consoleToken, features: consoleFeatures() });
      return;
    }
    const body = await readJson(req);
    const password = typeof body.password === "string" ? body.password : "";
    if (!password || !safeEqualText(password, consolePassword)) {
      sendJson(res, 401, { error: "控制台密码错误" });
      return;
    }
    const sessionId = crypto.randomBytes(24).toString("base64url");
    consoleSessions.set(sessionId, Date.now() + CONSOLE_SESSION_TTL_MS);
    sendJson(res, 200, { token: consoleToken, features: consoleFeatures() }, {
      "set-cookie": consoleSessionCookie(sessionId, req),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/logout") {
    if (consolePassword && !readConsoleSession(req)) {
      sendJson(res, 401, { error: "请先登录控制台" });
      return;
    }
    const sessionId = readCookie(req, "tosub2_session");
    if (sessionId) consoleSessions.delete(sessionId);
    sendJson(res, 200, { ok: true }, {
      "set-cookie": clearConsoleSessionCookie(req),
    });
    return;
  }

  const providedApiKey = readRequestApiKey(req);
  if (providedApiKey) {
    if (!hasValidExternalApiKey(req)) {
      sendJson(res, 401, { error: "访问密钥无效" });
      return;
    }
  } else {
    if (consolePassword && !readConsoleSession(req)) {
      sendJson(res, 401, { error: "请先登录控制台" });
      return;
    }

    if (req.headers["x-console-token"] !== consoleToken) {
      sendJson(res, 403, { error: "Invalid console token" });
      return;
    }
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/jobs") {
    const requestedPage = Math.max(1, Number.parseInt(requestUrl.searchParams.get("page") || "1", 10) || 1);
    const requestedPageSize = normalizePageSize(requestUrl.searchParams.get("pageSize"));
    await sendJobsPage(res, requestedPage, null, "", requestedPageSize);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/query") {
    const body = await readJson(req);
    const requestedPage = Math.max(1, Number.parseInt(body.page || "1", 10) || 1);
    const requestedPageSize = normalizePageSize(body.pageSize);
    const emailFilter = Array.isArray(body.emails) && body.emails.length ? normalizeEmailFilter(body.emails) : null;
    const searchQuery = normalizeSearchQuery(body.search);
    if (!emailFilter && !searchQuery) throw httpError(400, "请至少输入一个筛选邮箱或搜索关键词");
    await sendJobsPage(res, requestedPage, emailFilter, searchQuery, requestedPageSize);
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/settings") {
    sendJson(res, 200, publicConsoleSettings());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/settings") {
    const body = await readJson(req);
    let changedProxyIds = [];
    if (Object.hasOwn(body, "accountProxies")) {
      changedProxyIds = proxyPool.replace(body.accountProxies);
      consoleSettings.accountProxyUrl = proxyPool.entries[0]?.proxyUrl || "";
    } else if (Object.hasOwn(body, "accountProxyUrl")) {
      // 旧客户端仅修改兼容单项，不覆盖其他代理。
      const proxyUrl = normalizeProxyUrl(body.accountProxyUrl);
      const entries = proxyPool.storedEntries();
      const index = entries.findIndex((entry) => entry.proxyUrl === consoleSettings.accountProxyUrl);
      if (index >= 0) {
        if (proxyUrl) entries[index] = { ...entries[index], proxyUrl };
        else entries.splice(index, 1);
      } else if (proxyUrl) entries.push({ proxyUrl });
      changedProxyIds = proxyPool.replace(entries);
      consoleSettings.accountProxyUrl = proxyPool.entries[0]?.proxyUrl || "";
    }
    if (Object.hasOwn(body, "smsSettings")) {
      const smsSettings = normalizeConsoleSmsSettings(body.smsSettings);
      if (!smsSettings) throw httpError(400, "接码配置格式不正确");
      consoleSettings.smsSettings = smsSettings;
    }
    await persistConsoleSettings();
    if (changedProxyIds.length) void proxyPool.check(changedProxyIds, "automatic");
    sendJson(res, 200, publicConsoleSettings());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/mail-request-config") {
    const body = await readJson(req);
    mailRequestConfig = normalizeMailRequestConfig(body.config);
    consoleSettings.mailRequestConfig = mailRequestConfig;
    await persistConsoleSettings();
    sendJson(res, 200, {
      config: {
        method: mailRequestConfig.method,
        urlConfigured: Boolean(mailRequestConfig.url),
        headerCount: Object.keys(mailRequestConfig.headers).length,
      },
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/proxy-check") {
    const body = await readJson(req);
    const proxyUrl = normalizeProxyUrl(body.proxyUrl);
    if (!proxyUrl) throw httpError(400, "请先填写代理地址");
    const solver = body.solver === true;
    const results = await runProxyCheck(proxyUrl, { solver });
    sendJson(res, 200, { solver, results });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/proxy-pool/check") {
    const body = await readJson(req);
    if (body.ids !== undefined && (!Array.isArray(body.ids) || body.ids.some((id) => typeof id !== "string"))) {
      throw httpError(400, "代理 ID 列表格式不正确");
    }
    if (body.ids?.some((id) => !proxyPool.entries.some((entry) => entry.id === id))) {
      throw httpError(404, "代理不存在，请刷新列表");
    }
    await proxyPool.check(body.ids, "manual");
    sendJson(res, 200, publicConsoleSettings());
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/tls-profile") {
    sendJson(res, 200, {
      profile: tlsProfileSetting || "",
      effective: effectiveTlsProfile(),
      env: String(process.env.TOSUB2_TLS_PROFILE || "").trim() || null,
      defaultProfile: DEFAULT_TLS_PROFILE,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/tls-profile") {
    const body = await readJson(req);
    tlsProfileSetting = normalizeTlsProfileSetting(body.profile) || null;
    syncDirectTlsProfileProbe();
    // 指纹更改后，旧健康结果不能用于新指纹下的随机分配。
    for (const entry of proxyPool.entries) entry.status = "unknown";
    void proxyPool.check(undefined, "manual");
    await persistTlsProfileConfiguration();
    await persistConsoleSettings();
    sendJson(res, 200, {
      profile: tlsProfileSetting || "",
      effective: effectiveTlsProfile(),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs") {
    const body = await readJson(req);
    const email = String(body.email || "").trim();
    if (!isEmail(email)) {
      sendJson(res, 400, { error: "Please enter a valid email address" });
      return;
    }
    const hasCredentialUpdate = ["password", "mailApiUrl", "mailRequestBody", "totpSecret"].some((key) => Object.hasOwn(body, key));
    const credentials = normalizeLoginCredentials(body);
    const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
    const proxyUrl = hasProxyUpdate ? normalizeProxyUrl(body.proxyUrl) : null;
    const registerOnly = body.registerOnly === true;
    const result = await withEmailJobLock(email, async () => {
      const existing = findJobByEmail(email);
      if (existing) {
        if (hasCredentialUpdate) await updateJobCredentials(existing, credentials, { proxyUrl, hasProxyUpdate });
        else if (hasProxyUpdate) await updateJobProxy(existing, resolveAccountProxyUrl(proxyUrl));
        return { job: existing, created: false, updated: hasCredentialUpdate || hasProxyUpdate };
      }
      return { job: await startJob(email, credentials, resolveAccountProxyUrl(proxyUrl), { registerOnly }), created: true, updated: false };
    });
    sendJson(res, result.created ? 201 : 200, { ...result, job: publicJob(result.job) });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/batch") {
    const body = await readJson(req);
    const entries = parseBatchEntries(body.text, mailRequestConfig);
    const hasProxyUpdate = Object.hasOwn(body, "proxyUrl");
    const proxyUrl = hasProxyUpdate ? normalizeProxyUrl(body.proxyUrl) : null;
    if (!proxyUrl && entries.some((entry) => !findJobByEmail(entry.email))) resolveAccountProxyUrl(null);
    const registerOnly = body.registerOnly === true;
    const results = await Promise.all(entries.map((entry) => withEmailJobLock(entry.email, async () => {
      const existing = findJobByEmail(entry.email);
      if (existing) {
        await updateJobCredentials(existing, entry, { proxyUrl, hasProxyUpdate });
        return { job: existing, updated: true };
      }
      return { job: await startJob(entry.email, entry, resolveAccountProxyUrl(proxyUrl), { registerOnly }), updated: false };
    })));
    sendJson(res, 201, {
      jobs: results.map((item) => publicJob(item.job)),
      created: results.filter((item) => !item.updated).length,
      updated: results.filter((item) => item.updated).length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/download-batch") {
    const body = await readJson(req);
    await downloadBatchResult(res, body.ids);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/export-source") {
    const body = await readJson(req);
    await exportSourceAccounts(res, body.ids);
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/delete-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const emails = [...new Set(selected.map((job) => job.email.toLowerCase()))];
    await Promise.all(emails.map((email) => withEmailJobLock(email, () => deleteJobsByEmail(email))));
    sendJson(res, 200, { deleted: emails.length });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/reauthorize-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const unsupported = selected.find(
      (job) => !["completed", "failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    );
    if (unsupported) throw httpError(409, `${unsupported.email} 当前仍在进行中，不能重新授权`);
    await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (job.status === "completed") await regenerateJob(job, body);
      else await retryJob(job, body);
    })));
    sendJson(res, 200, { jobs: selected.map(publicJob), started: selected.length });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/relogin-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const started = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canForceRelogin(job)) return null;
      await forceReloginJob(job, body);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号当前都不能重新登录");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/setup-2fa-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const started = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canSetupTotp(job)) return null;
      await startTotpSetup(job, body);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号都不能设置 2FA");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/add-password-batch") {
    const body = await readJson(req);
    const selected = resolveSelectedJobs(body.ids);
    const started = await Promise.all(selected.map((job) => withEmailJobLock(job.email, async () => {
      if (!canAddPassword(job)) return null;
      await startPasswordAdd(job, body);
      return job;
    })));
    const eligible = started.filter(Boolean);
    if (!eligible.length) throw httpError(409, "选中的账号当前都不能添加密码");
    sendJson(res, 200, {
      jobs: eligible.map(publicJob),
      started: eligible.length,
      skipped: selected.length - eligible.length,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/jobs/cancel-all") {
    const canceled = await cancelAllJobs();
    sendJson(res, 200, { canceled });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/groups") {
    const body = await readJson(req);
    const config = resolveSub2ApiConfig(body.config);
    sendJson(res, 200, { groups: await listSub2ApiGroups(config) });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/options") {
    const body = await readJson(req);
    const config = resolveSub2ApiConfig(body.config);
    const [groups, proxyPayload] = await Promise.all([
      listSub2ApiGroups(config),
      requestSub2Api(config, "/api/v1/admin/proxies/all"),
    ]);
    const proxies = Array.isArray(proxyPayload) ? proxyPayload : Array.isArray(proxyPayload?.data) ? proxyPayload.data : [];
    sendJson(res, 200, {
      groups,
      proxies: proxies
        .filter((proxy) => proxy && Number.isInteger(Number(proxy.id)))
        .map((proxy) => ({
          id: Number(proxy.id),
          name: String(proxy.name || `代理 ${proxy.id}`),
          protocol: String(proxy.protocol || ""),
          host: String(proxy.host || ""),
          port: Number(proxy.port || 0),
          ipAddress: String(proxy.ip_address || ""),
          status: String(proxy.status || "active"),
        })),
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/upload") {
    const body = await readJson(req);
    const config = resolveSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    const downloadable = selected.filter((job) => job.resultSaved);
    if (downloadable.length === 0) throw httpError(409, "选中的任务里没有已完成的导入文件");
    const payload = await buildSub2ApiUploadPayload(downloadable);
    const idempotencyKey = `tosub2-upload-${crypto.randomUUID()}`;

    const accounts = payload.accounts.map((account) => {
      const { proxy_key: _proxyKey, ...accountData } = account;
      const credentials = { ...(account.credentials || {}) };
      const extra = {
        ...(account.extra && typeof account.extra === "object" ? account.extra : {}),
        codex_fingerprint_mode: config.codexFingerprintMode,
      };
      if (config.modelWhitelist.length) {
        credentials.model_mapping = Object.fromEntries(config.modelWhitelist.map((model) => [model, model]));
      }
      return {
        ...accountData,
        credentials,
        extra,
        status: "active",
        schedulable: true,
        group_ids: config.groupIds.length ? config.groupIds : (account.group_ids || []),
        ...(config.proxyId ? { proxy_id: config.proxyId } : {}),
        ...(config.concurrency !== null ? { concurrency: config.concurrency } : {}),
        ...(config.loadFactor !== null ? { load_factor: config.loadFactor } : {}),
        ...(config.priority !== null ? { priority: config.priority } : {}),
      };
    });
    const result = await requestSub2Api(config, "/api/v1/admin/accounts/batch", {
      method: "POST",
      headers: { "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ accounts }),
    });

    sendJson(res, 200, {
      selected: selected.length,
      uploaded: downloadable.length,
      skipped: selected.length - downloadable.length,
      groupIds: config.groupIds,
      result,
    });
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/update") {
    const body = await readJson(req);
    const config = resolveSub2ApiConfig(body.config);
    const selected = resolveSelectedJobs(body.ids);
    const downloadable = selected.filter((job) => job.resultSaved);
    if (downloadable.length === 0) throw httpError(409, "选中的任务里没有已完成的导入文件");
    const payload = await buildSub2ApiUploadPayload(downloadable);

    // 按邮箱匹配所选号池中的远端账号；匹配不到直接失败，不会新建账号
    const remoteAccountsByEmail = await mapSub2ApiAccountsByEmail(config);
    const missingEmails = [];
    const updateTargets = [];
    for (const account of payload.accounts) {
      const email = sub2ApiAccountEmail(account);
      const remoteAccounts = email ? remoteAccountsByEmail.get(email) : null;
      if (!remoteAccounts?.length) {
        missingEmails.push(email || String(account.name || "").trim() || "未知账号");
        continue;
      }
      if (!account.credentials || typeof account.credentials !== "object") {
        throw httpError(409, `${email} 的导入文件缺少凭据`);
      }
      updateTargets.push({ account, remoteAccounts });
    }
    if (missingEmails.length) {
      throw httpError(409, `以下账号在所选号池中不存在，无法更新：${missingEmails.join("、")}`);
    }

    let updated = 0;
    for (const { account, remoteAccounts } of updateTargets) {
      for (const remoteAccount of remoteAccounts) {
        if (await updateSub2ApiAccountCredentials(config, remoteAccount, account)) updated += 1;
      }
    }

    sendJson(res, 200, {
      selected: selected.length,
      updated,
      skipped: selected.length - downloadable.length,
      groupIds: config.groupIds,
    });
    return;
  }

  if ((req.method === "POST" && requestUrl.pathname === "/api/sub2api/relogin")
    || (req.method === "GET" && requestUrl.pathname === "/api/sub2api/relogin/status")) {
    await handleSub2ApiReloginRequest(req, res, requestUrl);
    return;
  }

  if (req.method === "GET" && requestUrl.pathname === "/api/sub2api/monitor") {
    sendJson(res, 200, publicSub2ApiMonitorState());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/monitor") {
    const body = await readJson(req);
    // 关闭监控也保留配置，供其他设备读取和后续重新启用
    const config = body.config ? resolveSub2ApiConfig(body.config) : sub2ApiMonitorConfig;
    if (config) sub2ApiMonitorConfig = { ...config, enabled: body.enabled === true };
    sub2ApiMonitorState.lastError = null;
    await persistSub2ApiMonitorConfiguration();
    scheduleSub2ApiMonitor();
    sendJson(res, 200, publicSub2ApiMonitorState());
    return;
  }

  if (req.method === "POST" && requestUrl.pathname === "/api/sub2api/monitor/check") {
    if (!sub2ApiMonitorConfig?.enabled) throw httpError(409, "请先启用 Sub2API 号池监控");
    const body = await readJson(req);
    const includeIneligible = body?.includeIneligible === true;
    const result = await runSub2ApiMonitor("manual", { includeIneligible });
    sendJson(res, 200, { ...publicSub2ApiMonitorState(), result });
    return;
  }

  const providerOptionsMatch = /^\/api\/sms-providers\/([a-z0-9_-]+)\/options$/.exec(requestUrl.pathname);
  if (req.method === "POST" && providerOptionsMatch) {
    const body = await readJson(req);
    let smsClient;
    try {
      smsClient = createSmsProvider(providerOptionsMatch[1], body.config, {
        lubanApiBase: process.env.LUBAN_SMS_API_BASE,
        smsBowerApiBase: process.env.SMSBOWER_API_BASE,
      });
      if (!smsClient.listNumberOptions) throw httpError(400, "该接码平台不支持价格查询");
      const options = await smsClient.listNumberOptions();
      sendJson(res, 200, { providerId: smsClient.id, options });
    } catch (error) {
      if (error?.status) throw error;
      throw httpError(502, safeSmsProviderError(error, body.config?.apiKey));
    }
    return;
  }

  const match = /^\/api\/jobs\/([a-f0-9-]+)(?:\/(input|cancel|retry|regenerate|relogin|setup-2fa|add-password|logs|download|sms-number|luban-number))?$/.exec(requestUrl.pathname);
  if (!match) {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  const job = jobs.get(match[1]);
  if (!job) {
    sendJson(res, 404, { error: "Login flow not found" });
    return;
  }

  const action = match[2];
  if (req.method === "GET" && action === "logs") {
    sendJson(res, 200, { id: job.id, logs: job.logs });
    return;
  }
  if (req.method === "GET" && action === "download") {
    await downloadResult(res, job);
    return;
  }
  if (req.method === "POST" && ["sms-number", "luban-number"].includes(action)) {
    const body = await readJson(req);
    const providerId = action === "luban-number" ? "luban" : body.providerId;
    const config = action === "luban-number"
      ? { apiKey: body.apiKey, serviceId: body.serviceId }
      : body.config;
    await withEmailJobLock(job.email, () => acquireSmsNumber(job, providerId, config));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "cancel") {
    await withEmailJobLock(job.email, () => cancelJob(job));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "retry") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => retryJob(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "regenerate") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => regenerateJob(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "relogin") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => forceReloginJob(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "setup-2fa") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startTotpSetup(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "add-password") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => startPasswordAdd(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }
  if (req.method === "POST" && action === "input") {
    const body = await readJson(req);
    await withEmailJobLock(job.email, () => submitJobInput(job, body));
    sendJson(res, 200, { job: publicJob(job) });
    return;
  }

  sendJson(res, 405, { error: "Method not allowed" });
}

async function sendJobsPage(res, requestedPage, emailFilter = null, searchQuery = "", pageSize = PAGE_SIZE) {
  await syncCompletedOutputs();
  const allJobs = listUniqueJobs();
  const emailSet = emailFilter?.length ? new Set(emailFilter) : null;
  const search = searchQuery.toLowerCase();
  const visibleJobs = allJobs.filter((job) => {
    const email = job.email.toLowerCase();
    if (emailSet && !emailSet.has(email)) return false;
    if (search && !email.includes(search)) return false;
    return true;
  });
  const total = visibleJobs.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const start = (page - 1) * pageSize;
  sendJson(res, 200, {
    jobs: visibleJobs.slice(start, start + pageSize).map(publicJob),
    selection: visibleJobs.map(publicSelectionJob),
    pagination: { page, pageSize, total, totalPages, totalAll: allJobs.length },
    filter: { active: Boolean(emailSet), requested: emailFilter?.length || 0, matched: total, search },
    stats: {
      active: allJobs.filter(occupiesActiveSlot).length,
      queued: allJobs.filter((job) => job.status === "queued").length,
      completed: allJobs.filter((job) => job.status === "completed").length,
    },
  });
}

function normalizePageSize(value) {
  const pageSize = Number.parseInt(value, 10);
  return PAGE_SIZE_OPTIONS.has(pageSize) ? pageSize : PAGE_SIZE;
}

function normalizeSearchQuery(value) {
  return String(value || "").trim().toLowerCase().slice(0, 200);
}

function normalizeEmailFilter(value) {
  if (!Array.isArray(value) || value.length === 0) throw httpError(400, "请至少输入一个筛选邮箱");
  if (value.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多筛选 ${MAX_BATCH_JOBS} 个邮箱`);
  const unique = new Set();
  value.forEach((item, index) => {
    const email = String(item || "").trim().toLowerCase();
    if (!isEmail(email)) throw httpError(400, `第 ${index + 1} 个筛选邮箱格式错误`);
    unique.add(email);
  });
  return [...unique];
}

async function startJob(email, credentials = {}, proxyUrl = null, { registerOnly = false } = {}) {
  const { loginMode, mailApiUrl, mailRequestBody, password, totpSecret } = normalizeLoginCredentials(credentials);
  await saveStoredLoginCredentials(email, { password, totpSecret, proxyUrl });
  const id = crypto.randomUUID();
  const outputDir = path.join(OUTPUT_ROOT, id);
  const outputPath = path.join(outputDir, "sub2api-import-oauth.json");
  const checkpointPath = path.join(outputDir, LOGIN_CHECKPOINT_FILENAME);
  const totpResultPath = path.join(outputDir, TOTP_SETUP_RESULT_FILENAME);
  const passwordAddResultPath = path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME);
  await fsPromises.mkdir(outputDir, { recursive: true });

  const createdAt = new Date().toISOString();
  const job = {
    id,
    email,
    status: registerOnly ? "registered" : "queued",
    prompt: registerOnly ? "已登记凭据，等待授权或远端异常时自动登录" : "已加入任务队列",
    createdAt,
    updatedAt: createdAt,
    lastOperationAt: createdAt,
    lastOperationType: "initial_authorization",
    completedAt: null,
    planType: null,
    subscriptionExpiresAt: null,
    outputPath,
    checkpointPath,
    totpResultPath,
    passwordAddResultPath,
    logs: "",
    lastError: null,
    child: null,
    parserTail: "",
    resultSaved: false,
    loginMode,
    password,
    totpSecret,
    hasPasswordCredential: Boolean(password),
    hasTotpCredential: Boolean(totpSecret),
    proxyUrl,
    mailApiUrl,
    mailRequestBody,
    mailSeenCandidateKeys: new Set(),
    mailCandidateCounts: new Map(),
    mailStatus: mailApiUrl ? "baseline" : "manual",
    mailApiError: null,
    mailPollRunning: false,
    mailPollToken: null,
    mailPollResendCount: 0,
    mailPollCycleStartedAt: null,
    mailOtpRequestedAt: null,
    currentPhone: null,
    phoneError: null,
    restartRequired: false,
    attempt: 1,
    runId: null,
    runMode: null,
    queuedMode: registerOnly ? null : "full",
    queuedAt: registerOnly ? null : new Date().toISOString(),
    queuedStartPrompt: registerOnly ? null : "正在建立登录会话",
    directTlsFallbackAttempted: false,
    fallbackInProgress: false,
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpSetupResumesAuthorization: false,
    passwordAddError: null,
    passwordAddedAt: null,
    pendingNewPassword: null,
    passwordAddResumesAuthorization: false,
    loginCheckpointAvailable: false,
    totpKnownEnabled: false,
    totpSetupAttempt: 0,
    totpResultLoading: false,
    proxyRiskRetryCount: 0,
    proxyConnectionFailureCount: 0,
    networkRetryCount: 0,
    proxyRiskRestarting: false,
    networkRetryRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
    queueRunId: null,
    lastAuthAutomated: false,
    lastAuthAutomationReason: registerOnly ? "仅登记凭据，尚未完成首次登录" : "尚未完成可验证的全自动登录",
    lastAuthAutomatedAt: null,
    lastAuthRequirements: null,
    authAutomationAttempt: null,
    awaitingFirstLogin: registerOnly,
    autoRepairBlocked: false,
    autoRepairBlockedReason: null,
    autoRepairBlockedAt: null,
    autoRepairLastAttemptAt: null,
    autoRepairLastSuccessAt: null,
    autoRepairLastError: null,
    autoRepairPendingAccountIds: [],
    autoRepairPendingBackend: null,
    autoRepairPendingMode: null,
    sub2apiRelogin: null,
    manualInputAutoRetryCount: 0,
    autoRepairOperation: null,
    ...newSmsState(),
  };
  if (!registerOnly) beginAuthorizationAutomationAttempt(job, "initial");
  registerJob(job);
  await saveJobMetadata(job);
  if (!registerOnly) scheduleQueuedJobs();
  return job;
}

function scheduleQueuedJobs() {
  if (shuttingDown || queueSchedulingPaused) return;
  let availableSlots = MAX_ACTIVE_JOBS - [...jobs.values()].filter(occupiesActiveSlot).length;
  if (availableSlots <= 0) return;
  const queuedJobs = [...jobs.values()]
    .filter((job) => job.status === "queued")
    .sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)));
  for (const job of queuedJobs.slice(0, availableSlots)) {
    const mode = job.queuedMode || "full";
    const queueRunId = crypto.randomUUID();
    job.queueRunId = queueRunId;
    job.status = mode === "refresh"
      ? "refreshing"
      : mode === "totp_setup"
        ? "totp_starting"
        : mode === "password_add"
          ? "password_add_starting"
          : "starting";
    job.prompt = job.queuedStartPrompt || (mode === "refresh"
      ? "正在使用已有刷新令牌直接生成新授权"
      : mode === "totp_setup"
        ? "正在重新验证账号并准备设置 2FA"
        : mode === "password_add"
          ? "正在重新验证账号并准备添加密码"
          : "正在建立登录会话");
    job.queuedAt = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    void prepareAndLaunchJob(job, mode, queueRunId);
    availableSlots -= 1;
    if (availableSlots <= 0) break;
  }
}

async function prepareAndLaunchJob(job, mode, queueRunId) {
  try {
    if (mode === "full" && job.discardLoginCheckpoint) await removePrivateFile(job.checkpointPath);
    if (["full", "totp_setup", "password_add"].includes(mode) && job.mailApiUrl) await loadMailboxBaseline(job);
    if (job.deleted || !isActive(job.status) || job.status === "queued" || job.queueRunId !== queueRunId) return;
    launchJob(job, { mode });
  } catch (error) {
    if (mode === "totp_setup") {
      restoreTotpSetupFailure(job, `准备 2FA 设置失败：${error.message}`);
    } else if (mode === "password_add") {
      restorePasswordAddFailure(job, `准备添加密码失败：${error.message}`);
    } else {
      failJob(job, `准备登录任务失败：${error.message}`);
    }
    scheduleQueuedJobs();
  }
}

function enqueueJob(job, mode, startPrompt) {
  job.queueRunId = null;
  job.status = "queued";
  job.prompt = "已加入任务队列";
  job.queuedMode = mode;
  job.queuedAt = new Date().toISOString();
  job.queuedStartPrompt = startPrompt;
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

function launchJob(job, options = {}) {
  // 已被删除的任务不再启动子进程，避免子进程回写输出目录后任务被重新导入
  if (job.deleted) return;
  const mode = options.mode || "full";
  if (mode === "full" && !job.authAutomationAttempt) {
    beginAuthorizationAutomationAttempt(job, "login");
  }
  const runId = crypto.randomUUID();
  job.runId = runId;
  job.runMode = mode;
  job.mailOtpRequestedAt = null;
  job.mailPollResendCount = 0;
  job.mailPollCycleStartedAt = null;
  const args = mode === "refresh"
    ? [
        PROTOCOL_SCRIPT,
        "--refresh-sub2api",
        job.outputPath,
        "--sub2api-out",
        job.outputPath,
        "--verbose",
      ]
    : mode === "totp_setup"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          "--setup-totp",
          "--totp-result",
          job.totpResultPath,
          ...(job.totpSetupResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
          "--verbose",
        ]
    : mode === "password_add"
      ? [
          PROTOCOL_SCRIPT,
          "--email",
          job.email,
          "--add-password",
          "--password-add-result",
          job.passwordAddResultPath,
          ...(job.passwordAddResumesAuthorization ? ["--resume-checkpoint", job.checkpointPath] : []),
          "--verbose",
        ]
    : [
        PROTOCOL_SCRIPT,
        "--email",
        job.email,
        "--output-mode",
        "sub2api",
        "--sub2api-out",
        job.outputPath,
        "--checkpoint",
        job.checkpointPath,
        ...(!job.discardLoginCheckpoint ? ["--resume-checkpoint", job.checkpointPath] : []),
        "--verbose",
      ];
  const effectiveProxyUrl = activeJobProxyUrl(job, mode);
  if (effectiveProxyUrl) {
    appendJobLog(job, `[proxy] 本次任务使用代理：${formatProxyHostPort(effectiveProxyUrl)}\n`);
  }
  const child = spawn(process.execPath, args, {
    cwd: WORKSPACE_ROOT,
    env: {
      ...process.env,
      CHATGPT_LOGIN_PASSWORD: job.password || "",
      CHATGPT_TOTP_SECRET: job.totpSecret || "",
      CHATGPT_NEW_PASSWORD: mode === "password_add" ? job.pendingNewPassword || "" : "",
      CHATGPT_PROXY_URL: effectiveProxyUrl,
      CHATGPT_PROXY_MAX_ATTEMPTS: String(Math.max(0, MAX_PROXY_RISK_RETRIES - (job.proxyRiskRetryCount || 0))),
      TOSUB2_TLS_PROFILE: effectiveTlsProfile(),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  job.child = child;

  child.stdout.on("data", (chunk) => {
    if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"));
  });
  child.stderr.on("data", (chunk) => {
    if (job.runId === runId) consumeOutput(job, chunk.toString("utf8"));
  });
  child.on("error", (error) => {
    void withEmailJobLock(job.email, async () => {
      if (job.runId !== runId) return;
      if (mode === "totp_setup") restoreTotpSetupFailure(job, `无法启动 2FA 设置进程：${error.message}`);
      else if (mode === "password_add") restorePasswordAddFailure(job, `无法启动添加密码进程：${error.message}`);
      else failJob(job, `无法启动登录进程：${error.message}`);
    });
  });
  child.on("close", (code, signal) => {
    void withEmailJobLock(job.email, () => handleChildClose(job, { code, signal, mode, runId }))
      .catch((error) => {
        handleChildCloseFailure(job, mode, runId, error);
      });
  });
}

async function handleChildClose(job, { code, signal, mode, runId }) {
  if (job.runId !== runId) return;
  stopMailPolling(job);
  job.child = null;
  if (mode === "totp_setup") {
    await finishTotpSetup(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (mode === "password_add") {
    await finishPasswordAdd(job, code, signal);
    scheduleQueuedJobs();
    return;
  }
  if (["canceled", "reauth_required"].includes(job.status)) {
    await finishSub2ApiAutoRepairFailure(job);
    scheduleQueuedJobs();
    return;
  }
  if (code === 0 && job.resultSaved && (await fileExists(job.outputPath))) {
    if (mode === "full" && job.fallbackProxyUrl) {
      // 兜底代理完成授权后才覆盖账号凭据，失败时保留原代理。
      const succeededFallbackProxy = job.fallbackProxyUrl;
      await saveStoredLoginCredentials(job.email, { ...job, proxyUrl: succeededFallbackProxy });
      job.proxyUrl = succeededFallbackProxy;
      job.fallbackProxyUrl = null;
      appendJobLog(job, `[proxy] 备用代理${formatProxyTag(succeededFallbackProxy)}授权成功，已更新账号代理配置。\n`);
    }
    job.attemptedProxyUrls = null;
    job.discardLoginCheckpoint = false;
    if (mode === "full") completeAuthorizationAutomationAttempt(job);
    await syncJobSubscriptionMetadataFromOutput(job);
    job.loginCheckpointAvailable = false;
    job.status = "completed";
    job.prompt = "授权完成，可以下载导入文件";
    job.completedAt = new Date().toISOString();
    touch(job);
    await saveJobMetadata(job);
    await finishSub2ApiAutoRepairSuccess(job);
    scheduleQueuedJobs();
    return;
  }
  if (job.status !== "failed") {
    if (await fileExists(job.checkpointPath)) {
      markResumeAvailable(job, signal ? `登录进程被 ${signal} 终止` : "登录流程中断");
    } else {
      failJob(job, signal ? `登录进程被 ${signal} 终止` : `登录进程退出，代码 ${code ?? "未知"}`);
    }
  }
  await finishSub2ApiAutoRepairFailure(job);
  scheduleQueuedJobs();
}

function handleChildCloseFailure(job, mode, runId, error) {
  if (job.runId !== runId && !(["totp_setup", "password_add"].includes(mode) && job.runId === null)) return;
  const message = `收尾处理失败：${error.message}`;
  if (mode === "totp_setup") {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，2FA 密钥尚未完成安全保存";
    job.totpSetupError = `${message}；已保留 2FA 结果文件，请重试保存`;
    job.runMode = null;
    job.runId = null;
  } else if (mode === "password_add") {
    restorePasswordAddFailure(job, message);
  } else {
    failJob(job, message);
  }
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

async function retryJob(job, options = {}) {
  if (!["failed", "canceled", "reauth_required", "resume_available"].includes(job.status)) {
    throw httpError(409, "当前任务不需要重新授权");
  }
  const retryingSecurityCheck = Boolean(job.securityCheckRequired);
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = resolveAccountProxyUrl(options.proxyUrl);
    const persisted = await saveStoredLoginCredentials(job.email, job);
  }
  const resumingCheckpoint = !job.discardLoginCheckpoint && (job.status === "resume_available"
    || (retryingSecurityCheck && await fileExists(job.checkpointPath)));
  stopMailPolling(job);
  if (resumingCheckpoint) stopSmsPolling(job);
  else releaseSmsNumber(job, "idle");
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  const startPrompt = retryingSecurityCheck && resumingCheckpoint
    ? "正在使用已有登录状态重试手机号绑定"
    : "正在重新建立登录会话";
  job.lastError = null;
  job.parserTail = "";
  job.completedAt = null;
  job.currentPhone = resumingCheckpoint ? (job.currentPhone || job.smsNumber) : null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.attempt += 1;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.networkRetryCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.mailCandidateCounts.clear();
  job.manualInputAutoRetryCount = 0;
  clearAutoRepairBlock(job);
  job.autoRepairOperation = null;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  job.autoRepairPendingMode = null;
  beginAuthorizationAutomationAttempt(job, "manual_retry");
  recordJobOperation(job, resumingCheckpoint ? "resume" : "reauthorize");
  appendJobLog(
    job,
    retryingSecurityCheck
      ? `\n[retry] 开始第 ${job.attempt} 次手动重试；优先复用已有登录检查点。\n`
      : `\n[retry] 开始第 ${job.attempt} 次授权登录。\n`,
  );
  enqueueJob(job, "full", startPrompt);
}

async function regenerateJob(job, options = {}) {
  if (job.status !== "completed" || !job.resultSaved) {
    throw httpError(409, "只能为已经完成的任务重新生成授权");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = resolveAccountProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  job.lastError = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  releaseSmsNumber(job, "idle");
  job.restartRequired = false;
  job.completedAt = null;
  job.attempt += 1;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.networkRetryCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  recordJobOperation(job, "reauthorize");
  appendJobLog(job, `\n[refresh] 第 ${job.attempt} 次生成：优先使用已有刷新令牌。\n`);
  enqueueJob(job, "refresh", "正在使用已有刷新令牌直接生成新授权");
}

async function forceReloginJob(job, options = {}, context = {}) {
  const inputRetry = Boolean(context.preserveManualInputAutoRetry);
  if (inputRetry && (job.runId !== context.inputRetryRunId || !canRestartForManualInput(job, true))) return false;
  if (!canForceRelogin(job) && !inputRetry) {
    throw httpError(409, "当前任务正在进行中，不能重新登录");
  }
  await reloadMissingJobCredentials(job);
  if (inputRetry && (job.runId !== context.inputRetryRunId || !canRestartForManualInput(job, true))) return false;
  if (!canForceRelogin(job) && !inputRetry) {
    throw httpError(409, "当前任务正在进行中，不能重新登录");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = resolveAccountProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  await Promise.all([
    removePrivateFile(job.checkpointPath),
    removePrivateFile(job.totpResultPath),
  ]);
  job.loginCheckpointAvailable = false;
  job.lastError = null;
  job.parserTail = "";
  job.completedAt = null;
  job.currentPhone = null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.networkRetryCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.mailCandidateCounts.clear();
  if (!inputRetry) job.manualInputAutoRetryCount = 0;
  job.attempt += 1;
  if (!context.autoRepair) {
    clearAutoRepairBlock(job);
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = null;
    job.autoRepairPendingMode = null;
  }
  job.autoRepairOperation = context.autoRepair || null;
  if (context.autoRepair) {
    job.autoRepairLastAttemptAt = new Date().toISOString();
    job.autoRepairLastError = null;
    job.autoRepairPendingAccountIds = [...new Set(context.autoRepair.accountIds || [])];
    job.autoRepairPendingBackend = context.autoRepair.backend || null;
  }
  const autoRepairSource = context.autoRepair?.source === "single_relogin"
    ? "sub2api_single_relogin"
    : context.autoRepair ? "sub2api_monitor" : "manual_relogin";
  beginAuthorizationAutomationAttempt(job, autoRepairSource);
  recordJobOperation(job, context.autoRepair ? "automatic_relogin" : "relogin");
  appendJobLog(job, `\n[relogin] 第 ${job.attempt} 次授权：跳过刷新令牌并强制重新登录。\n`);
  if (job.hasTotpCredential && !job.totpSecret) {
    appendJobLog(job, "[mfa] 本地未能读取已记录的 2FA 密钥，遇到 2FA 时需要手动输入验证码。\n");
  }
  enqueueJob(job, "full", "正在强制重新登录并完成授权");
  return true;
}

async function reloadMissingJobCredentials(job) {
  if (
    (job.password || !job.hasPasswordCredential)
    && (job.totpSecret || !job.hasTotpCredential)
    && job.proxyUrl
  ) return;
  const stored = await loadStoredLoginCredentials(job.email);
  job.password ||= stored.password;
  job.totpSecret ||= stored.totpSecret;
  job.proxyUrl ||= stored.proxyUrl || resolveAccountProxyUrl(null);
  if (job.password) job.hasPasswordCredential = true;
  if (job.totpSecret) job.hasTotpCredential = true;
  if (stored.password || stored.totpSecret || stored.proxyUrl) {
    await saveStoredLoginCredentials(job.email, job);
  }
}

async function startTotpSetup(job, options = {}) {
  if (!canSetupTotp(job)) {
    throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未设置 2FA 的账号设置 2FA");
  }
  if (job.totpSecret || job.hasTotpCredential) {
    throw httpError(409, "该账号已经保存了 2FA 密钥，无需重复设置");
  }
  if (job.totpKnownEnabled) {
    throw httpError(409, "该账号已经启用 2FA，但本地没有它的原始密钥，无法重复创建");
  }
  const resumeAuthorization = !job.resultSaved;
  if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
    job.loginCheckpointAvailable = false;
    throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = resolveAccountProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.totpResultPath);
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupError = null;
  job.totpSetupAttempt = (job.totpSetupAttempt || 0) + 1;
  job.totpSetupResumesAuthorization = resumeAuthorization;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.networkRetryCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.parserTail = "";
  recordJobOperation(job, "setup_2fa");
  appendJobLog(job, `\n[2fa] 开始第 ${job.totpSetupAttempt} 次 2FA 设置，原授权文件保持不变。\n`);
  enqueueJob(job, "totp_setup", "正在重新验证账号并准备设置 2FA");
}

async function startPasswordAdd(job, options = {}) {
  if (!canAddPassword(job)) {
    throw httpError(409, "只能为已完成授权，或已保存邮箱登录检查点且尚未保存密码的账号添加密码");
  }
  const resumeAuthorization = !job.resultSaved;
  if (resumeAuthorization && !(await fileExists(job.checkpointPath))) {
    job.loginCheckpointAvailable = false;
    throw httpError(409, "邮箱登录检查点已丢失，请先重新登录");
  }
  if (Object.hasOwn(options, "proxyUrl")) {
    job.proxyUrl = resolveAccountProxyUrl(options.proxyUrl);
    await saveStoredLoginCredentials(job.email, job);
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.currentPhone = null;
  job.phoneError = null;
  await removePrivateFile(job.passwordAddResultPath);
  job.pendingNewPassword = generateStrongPassword();
  job.passwordAddResumesAuthorization = resumeAuthorization;
  job.passwordAddError = null;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.networkRetryCount = 0;
  job.directTlsFallbackAttempted = false;
  job.proxyRiskRestarting = false;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  job.lastError = null;
  job.parserTail = "";
  recordJobOperation(job, "add_password");
  appendJobLog(job, "\n[password-add] 开始为无密码账号添加密码，新密码不会写入协议日志。\n");
  enqueueJob(job, "password_add", "正在重新验证账号并准备添加密码");
}

function generateStrongPassword() {
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const symbols = "!@#%_";
  const all = `${lower}${upper}${digits}${symbols}`;
  const chars = [
    lower[crypto.randomInt(lower.length)],
    upper[crypto.randomInt(upper.length)],
    digits[crypto.randomInt(digits.length)],
    symbols[crypto.randomInt(symbols.length)],
  ];
  while (chars.length < 18) chars.push(all[crypto.randomInt(all.length)]);
  for (let index = chars.length - 1; index > 0; index -= 1) {
    const target = crypto.randomInt(index + 1);
    [chars[index], chars[target]] = [chars[target], chars[index]];
  }
  return chars.join("");
}

async function finishPasswordAdd(job, code, signal) {
  let result = null;
  try {
    result = JSON.parse(await fsPromises.readFile(job.passwordAddResultPath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") job.passwordAddError = `添加密码结果无法读取：${error.message}`;
  }

  if (
    result?.version === 1
    && String(result.email || "").toLowerCase() === job.email.toLowerCase()
    && typeof result.password === "string"
    && result.password === job.pendingNewPassword
  ) {
    job.password = result.password;
    job.hasPasswordCredential = true;
    job.loginMode = "password";
    job.passwordAddedAt = result.added_at || new Date().toISOString();
    const persisted = await saveStoredLoginCredentials(job.email, job);
    job.passwordAddError = persisted
      ? null
      : "当前系统不支持持久凭据存储，新密码仅在本次服务运行期间可用";
    job.prompt = persisted
      ? job.passwordAddResumesAuthorization
        ? "密码添加成功，可以继续未完成的 Codex 授权"
        : "密码添加成功，账号原始信息已经更新"
      : "密码添加成功，但新密码未能持久保存";
    appendJobLog(job, persisted
      ? "[password-add] 密码添加成功，新密码已安全保存，未写入协议日志。\n"
      : "[password-add] 密码添加成功，但当前系统不支持持久保存新密码。\n");
    if (persisted) await removePrivateFile(job.passwordAddResultPath);
  } else {
    job.prompt = job.passwordAddResumesAuthorization
      ? "本次添加密码未完成，原登录检查点仍可继续"
      : "原授权文件仍可使用，本次添加密码未完成";
    job.passwordAddError ||= signal
      ? `添加密码进程被 ${signal} 终止`
      : `添加密码进程退出，代码 ${code ?? "未知"}`;
    await removePrivateFile(job.passwordAddResultPath);
  }

  job.status = job.passwordAddResumesAuthorization ? "resume_available" : "completed";
  job.lastError = job.passwordAddResumesAuthorization
    ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
    : null;
  job.runMode = null;
  job.runId = null;
  job.pendingNewPassword = null;
  job.passwordAddResumesAuthorization = false;
  touch(job);
  await saveJobMetadata(job);
}

function restorePasswordAddFailure(job, message) {
  const resumeAuthorization = Boolean(job.passwordAddResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.prompt = resumeAuthorization
    ? "本次添加密码未完成，原登录检查点仍可继续"
    : "原授权文件仍可使用，本次添加密码未完成";
  job.passwordAddError = message;
  job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
  job.runMode = null;
  job.runId = null;
  job.pendingNewPassword = null;
  job.passwordAddResumesAuthorization = false;
  job.child?.kill("SIGTERM");
  job.child = null;
  touch(job);
  void removePrivateFile(job.passwordAddResultPath).catch(() => {});
  void saveJobMetadata(job).catch(() => {});
}

async function loadTotpSetupResult(job) {
  const data = JSON.parse(await fsPromises.readFile(job.totpResultPath, "utf8"));
  if (data?.version !== 1) throw new Error("2FA 设置结果文件格式不正确");
  if (data.already_enabled) {
    job.totpKnownEnabled = true;
    job.totpSetupSecret = null;
    job.totpSetupUri = null;
    return data;
  }
  const secret = normalizeTotpSecret(data.secret);
  const uri = String(data.otpauth_uri || "");
  if (!uri.startsWith("otpauth://totp/")) throw new Error("2FA 设置地址格式不正确");
  job.totpSetupSecret = secret;
  job.totpSetupUri = uri;
  if (data.activation_mode === "automatic") {
    if (job.status !== "totp_setup_otp") setStage(job, "working", "2FA 密钥已生成，正在自动激活");
  } else {
    setStage(job, "totp_setup_otp", "密钥已生成，请添加到验证器后输入当前 6 位验证码");
  }
  return data;
}

async function finishTotpSetup(job, code, signal) {
  const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
  let result = null;
  try {
    result = await loadTotpSetupResult(job);
  } catch (error) {
    if (error?.code !== "ENOENT" && !job.totpSetupError) job.totpSetupError = error.message;
  }

  const activationSucceeded = result?.activation_succeeded === true;
  let removeResult = false;
  if (code === 0 && result?.already_enabled) {
    job.totpKnownEnabled = true;
    job.prompt = "账号已经启用 2FA，但服务端不会返回原始密钥";
    job.totpSetupError = "如需自动登录，请重新导入这个账号原有的 2FA 密钥";
    removeResult = true;
  } else if ((code === 0 || activationSucceeded) && result?.secret) {
    const secret = normalizeTotpSecret(result.secret);
    job.totpSecret = secret;
    job.hasTotpCredential = true;
    job.totpKnownEnabled = true;
    const persisted = await saveStoredLoginCredentials(job.email, job);
    job.prompt = activationSucceeded && code !== 0
      ? "2FA 已激活并保存，但最终状态确认未完成"
      : resumeAuthorization
        ? "2FA 已设置并安全保存，可以继续未完成的 Codex 授权"
        : "2FA 已设置并安全保存，可以继续下载或重新授权";
    job.totpSetupError = !persisted
      ? "当前系统不支持持久凭据存储，2FA 密钥已保留在私有结果文件中，请不要删除该任务目录"
      : activationSucceeded && code !== 0
      ? "激活接口已返回成功，但后续确认请求失败；密钥已保留"
      : null;
    appendJobLog(job, persisted
      ? "[2fa] 2FA 设置成功，密钥已写入系统凭据存储，未写入协议日志。\n"
      : "[2fa] 2FA 设置成功，但当前系统不支持持久凭据存储；密钥已保留在私有结果文件中。\n");
    removeResult = persisted;
  } else {
    job.prompt = resumeAuthorization
      ? "本次 2FA 设置未完成，原登录检查点仍可继续"
      : "授权文件仍然可用，本次 2FA 设置未完成";
    job.totpSetupError ||= signal
      ? `2FA 设置进程被 ${signal} 终止`
      : `2FA 设置进程退出，代码 ${code ?? "未知"}`;
  }

  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.lastError = resumeAuthorization
    ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
    : null;
  job.runMode = null;
  job.runId = null;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupResumesAuthorization = false;
  if (removeResult || !result?.secret || result?.activation_succeeded === false) {
    await removePrivateFile(job.totpResultPath);
  }
  touch(job);
  await saveJobMetadata(job);
}

async function removePrivateFile(filePath) {
  if (!filePath) return;
  try {
    await fsPromises.unlink(filePath);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function restoreTotpSetupFailure(job, message) {
  const resumeAuthorization = Boolean(job.totpSetupResumesAuthorization);
  job.status = resumeAuthorization ? "resume_available" : "completed";
  job.prompt = resumeAuthorization
    ? "本次 2FA 设置未完成，原登录检查点仍可继续"
    : "授权文件仍然可用，本次 2FA 设置未完成";
  job.totpSetupError = message;
  job.totpSetupSecret = null;
  job.totpSetupUri = null;
  job.totpSetupResumesAuthorization = false;
  job.lastError = resumeAuthorization ? "点击继续流程可恢复 Codex 授权" : null;
  job.runMode = null;
  job.child?.kill("SIGTERM");
  job.child = null;
  void removePrivateFile(job.totpResultPath).catch(() => {});
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

async function fallbackFromRefresh(job) {
  if (job.runMode !== "refresh" || job.fallbackInProgress) return;
  job.fallbackInProgress = true;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.status = "starting";
  job.prompt = "已有授权状态已过期，正在重新进行邮箱登录";
  job.lastError = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  job.manualInputAutoRetryCount = 0;
  beginAuthorizationAutomationAttempt(job, "refresh_fallback");
  appendJobLog(job, "[refresh] 刷新令牌已失效，自动回退到邮箱验证码登录。\n");
  job.fallbackInProgress = false;
  if (job.status !== "canceled") {
    enqueueJob(job, "full", "刷新令牌已失效，正在重新登录并授权");
  }
  touch(job);
}

function consumeOutput(job, rawText) {
  const proxyAttemptScan = `${job.proxyAttemptParserTail || ""}${rawText}`;
  job.proxyAttemptParserTail = proxyAttemptScan.slice(-160);
  let proxyAttemptNotices = "";
  for (const match of proxyAttemptScan.matchAll(/\[proxy-session-attempt\]\s+([a-f0-9-]{36})/gi)) {
    const attemptId = match[1].toLowerCase();
    if (job.proxySessionAttemptIds.has(attemptId)) continue;
    job.proxySessionAttemptIds.add(attemptId);
    job.proxyRiskRetryCount = Math.min(MAX_PROXY_RISK_RETRIES, (job.proxyRiskRetryCount || 0) + 1);
    job.proxyConnectionFailureCount = 0;
    proxyAttemptNotices += `[proxy] 正在检测第 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个新代理会话${formatProxyTag(activeJobProxyUrl(job))}。\n`;
    void saveJobMetadata(job).catch(() => {});
  }
  const text = `${proxyAttemptNotices}${sanitizeLog(rawText)}`
    .replace(/^\[proxy-session-attempt\][^\r\n]*(?:\r?\n)?/gim, "");
  job.logs = `${job.logs}${text}`.slice(-MAX_LOG_CHARS);
  const scan = `${job.parserTail}${text}`;
  job.parserTail = scan.slice(-2_000);

  if (scan.includes("[3/5] Password login page reached.")) {
    markAuthorizationRequirement(job, "password");
    if (job.password) markAuthorizationAutomatic(job, "password");
  }
  if (scan.includes("[3/5] Email OTP page reached.")) {
    markAuthorizationRequirement(job, "emailOtp");
  }
  const mailRequestMarkers = [...scan.matchAll(/\[email-otp-requested-at\]\s+(\S+)/g)];
  const latestMailRequestAt = Date.parse(mailRequestMarkers.at(-1)?.[1] || "");
  if (Number.isFinite(latestMailRequestAt)) job.mailOtpRequestedAt = latestMailRequestAt;
  if (scan.includes("[checkpoint] Saved verified email login state.")
    || scan.includes("[checkpoint] Updated verified login state after adding the password.")
    || scan.includes("[checkpoint] Updated verified login state after setting 2FA.")) {
    if (isActive(job.status)) {
      job.discardLoginCheckpoint = false;
      job.loginCheckpointAvailable = true;
    }
  }

  if (scan.includes("[proxy-risk-retry]")) {
    void restartAfterProxyRisk(job, {
      connectionFailure: scan.includes("PROXY_CONNECTION_RETRY"),
    }).catch((error) => {
      finishProxyRiskRetries(job, `自动更换代理会话失败：${error.message}`);
    });
    return;
  }

  if (scan.includes("[network-retry]")) {
    void restartAfterNetworkError(job).catch((error) => {
      finishNetworkRetries(job, `自动重试网络错误失败：${error.message}`);
    });
    return;
  }

  if (job.runMode === "refresh" && scan.includes("REFRESH_TOKEN_INVALID")) {
    void fallbackFromRefresh(job);
    return;
  }

  if (job.runMode === "totp_setup" && scan.includes("[2fa-setup-ready]") && !job.totpResultLoading && !job.totpSetupSecret) {
    job.totpResultLoading = true;
    setStage(job, "working", "2FA 密钥已经生成，正在安全读取");
    void loadTotpSetupResult(job)
      .catch((error) => {
        job.totpSetupError = `无法读取 2FA 密钥：${error.message}`;
        job.child?.kill("SIGTERM");
        touch(job);
      })
      .finally(() => {
        job.totpResultLoading = false;
      });
  }

  if (job.runMode === "totp_setup" && scan.includes("[2fa-already-enabled]")) {
    job.totpKnownEnabled = true;
    setStage(job, "working", "账号已经启用 2FA，正在收尾");
  }

  if (job.runMode === "totp_setup" && scan.includes("[ok] 2FA setup activated")) {
    setStage(job, "working", "2FA 已激活，正在安全保存密钥");
  }

  if (scan.includes("[security-check-required]")) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "本次登录需要浏览器安全校验，2FA 尚未设置";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "添加密码需要浏览器安全校验，请稍后重试或更换代理 IP";
      touch(job);
      return;
    }
    requireBrowserSecurityCheck(job);
    return;
  }

  if (scan.includes("[profile-security-check-required]")) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "账号资料校验未通过，2FA 尚未设置";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "账号资料校验未通过，密码尚未添加";
      touch(job);
      return;
    }
    requireProfileSecurityCheck(job);
    return;
  }

  if (scan.includes("ACCOUNT_PROFILE_REQUIRED")) {
    failAccountProfileRequired(job);
    return;
  }

  const sessionErrorLines = [...scan.matchAll(/^\[error\]\s*([^\r\n]+)/gim)];
  const latestSessionError = sessionErrorLines.at(-1)?.[1] || "";
  if (/Your sign-in session is no longer valid|["']code["']\s*:\s*["'](?:invalid_state|invalid_auth_step)["']|Invalid authorization step/i.test(latestSessionError)) {
    if (job.runMode === "totp_setup") {
      job.totpSetupError = "设置 2FA 时登录状态失效，请稍后重试";
      touch(job);
      return;
    }
    if (job.runMode === "password_add") {
      job.passwordAddError = "添加密码时登录状态失效，请稍后重试";
      touch(job);
      return;
    }
    requireReauthorization(job, "当前登录状态已经失效，继续更换手机号也无法发送验证码");
    return;
  }

  if (scan.includes("[auth-expired]")) {
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.currentPhone = null;
    job.phoneError = null;
    setStage(job, "starting", "新登录状态被服务端拒绝，正在自动重新获取邮箱验证码");
  }

  // Automatic 2FA and the next email prompt can arrive in the same output chunk.
  const emailPromptIndex = scan.lastIndexOf("Email OTP (r=resend, q=quit):");
  const mfaReachedIndex = scan.lastIndexOf("[mfa] TOTP 2FA challenge reached.");
  const mfaPromptIndex = scan.lastIndexOf("2FA OTP (6 digits, q=quit):");
  const latestMfaIndex = Math.max(mfaReachedIndex, mfaPromptIndex);
  if (latestMfaIndex >= 0) markAuthorizationRequirement(job, "mfa");
  if (emailPromptIndex > latestMfaIndex) {
    markAuthorizationRequirement(job, "emailOtp");
    const rejected = scan.includes("[email-otp-rejected]");
    setStage(
      job,
      "email_otp",
      rejected
        ? "邮箱验证码错误，请重新输入或重新发送"
        : job.mailApiUrl
          ? "正在等待收码接口返回新验证码，也可以手动输入"
          : "请输入邮箱验证码",
    );
    if (job.mailApiUrl) void beginMailPolling(job);
  } else if (mfaReachedIndex > mfaPromptIndex) {
    setStage(job, "working", job.totpSecret ? "正在自动完成 2FA 验证" : "正在准备 2FA 验证");
  } else if (mfaPromptIndex > mfaReachedIndex) {
    setStage(job, "mfa_otp", "请输入 6 位 2FA 验证码");
  }
  if (scan.includes("Password (q=quit):")) {
    markAuthorizationRequirement(job, "password");
    stopMailPolling(job);
    setStage(job, "password", "请输入账号密码");
  }
  if (scan.includes("2FA setup OTP (6 digits, q=quit):")) {
    setStage(job, "totp_setup_otp", "请将密钥添加到验证器后输入当前 6 位验证码");
  }
  if (scan.includes("[mfa] Generated a 6-digit code from the configured 2FA key.")) {
    markAuthorizationAutomatic(job, "mfa");
  }
  const phoneNumberPromptIndex = scan.lastIndexOf("Phone number, E.164 format");
  const phoneOtpPromptIndex = scan.lastIndexOf("Phone OTP (r=resend, p=change phone, q=quit):");
  if (phoneNumberPromptIndex > phoneOtpPromptIndex) {
    stopMailPolling(job);
    setStage(job, "phone", "请输入需要绑定的手机号");
  } else if (phoneOtpPromptIndex > phoneNumberPromptIndex) {
    if (job.smsStatus !== "error") job.phoneError = null;
    setStage(
      job,
      "phone_otp",
      job.currentPhone ? `短信验证码已发送至 ${job.currentPhone}` : "请输入手机短信验证码",
    );
    if (job.smsOrderId && job.smsNumber === job.currentPhone) void beginSmsPolling(job);
  }

  const sendFailures = [...scan.matchAll(/\[warn\] Could not send SMS to (\+\d+):\s*([^\r\n]+)/g)];
  if (sendFailures.length) {
    const latest = sendFailures.at(-1);
    job.currentPhone = latest[1];
    job.phoneError = friendlyPhoneError(latest[2]);
    if (job.smsOrderId && job.smsNumber === job.currentPhone) {
      releaseSmsNumber(job, "error", "该平台手机号无法接收验证码，请重新取号或手动输入其他手机号");
    }
    setStage(job, "phone", `手机号 ${job.currentPhone} 无法接收验证码，请更换手机号`);
  }

  const validationFailures = [...scan.matchAll(/\[warn\] Phone OTP validation failed:\s*([^\r\n]+)/g)];
  if (validationFailures.length) {
    const validationMessage = validationFailures.at(-1)[1];
    job.phoneError = friendlyPhoneOtpError(validationMessage);
    stopSmsPolling(job);
    if (job.smsStatus === "submitted") {
      job.smsStatus = "error";
      job.smsError = "平台返回的验证码未通过验证，请重新发送或更换手机号";
    }
    setStage(
      job,
      "phone_otp",
      job.currentPhone ? `请重新输入发送至 ${job.currentPhone} 的验证码` : "请重新输入手机验证码",
    );
    if (shouldChangePhoneAfterOtpFailure(validationMessage)) {
      job.smsError = job.phoneError;
      appendJobLog(job, "[sms] 当前手机号已被服务端拒绝，停止提交旧验证码并自动返回换号步骤。\n");
      void submitJobInput(job, { action: "change_phone", value: "" }, {
        preservePhoneError: true,
      }).catch((error) => {
        failJob(job, `无法自动返回换号步骤：${error.message}`);
      });
      touch(job);
      return;
    }
  }
  if (scan.includes("[ok] Phone OTP validated")) {
    completeSmsNumber(job);
  }
  if (scan.includes("[5/5] Select workspace") || scan.includes("[6/6] Convert OAuth callback")) {
    setStage(job, "finalizing", "正在完成授权并生成文件");
  }
  if (scan.includes("[4/5] Existing workspace/session selected")) {
    setStage(job, "finalizing", "账号已绑定手机号，正在继续授权");
  }
  if (scan.includes("[ok] Saved sub2api import:")) {
    job.resultSaved = true;
    setStage(job, "finalizing", "导入文件已生成，正在收尾");
  }
  if (scan.includes("[ok] Account password added and saved securely")) {
    setStage(job, "finalizing", "密码已添加，正在安全保存新密码");
  }
  const errorMatches = [...scan.matchAll(/\[error\]\s*([^\r\n]+)/g)];
  if (errorMatches.length) {
    const errorMessage = extractResponseMessage(errorMatches.at(-1)[1]);
    if (job.runMode === "totp_setup") {
      job.totpSetupError = errorMessage;
    } else if (job.runMode === "password_add") {
      job.passwordAddError = errorMessage;
    } else {
      failJob(job, errorMessage);
    }
  }
  touch(job);
}

function activeJobProxyUrl(job, mode = job.runMode || job.queuedMode || "full") {
  return (mode === "full" && job.fallbackProxyUrl) || job.proxyUrl || "";
}

function formatProxyTag(proxyUrl) {
  const endpoint = formatProxyHostPort(proxyUrl);
  return endpoint ? `（${endpoint}）` : "";
}

async function selectNextJobProxy(job, mode) {
  if (mode !== "full") return false;
  job.attemptedProxyUrls ||= new Set([job.proxyUrl || ""]);
  const candidates = proxyPool.availableUrls().filter((url) => !job.attemptedProxyUrls.has(url));
  if (job.attemptedProxyUrls.size >= MAX_JOB_PROXIES || !candidates.length) {
    appendJobLog(job, job.attemptedProxyUrls.size >= MAX_JOB_PROXIES
      ? `[proxy] 本轮已使用 ${MAX_JOB_PROXIES} 个代理，停止切换。\n`
      : "[proxy] 没有其他未尝试的可用代理，停止切换。\n");
    return false;
  }
  const previousProxyTag = formatProxyTag(job.fallbackProxyUrl || job.proxyUrl);
  const proxyUrl = candidates[crypto.randomInt(candidates.length)];
  // 候选只在本轮使用，授权成功前不改变账号已保存的绑定。
  job.fallbackProxyUrl = proxyUrl;
  job.attemptedProxyUrls.add(proxyUrl);
  job.networkRetryCount = 0;
  job.proxyRiskRetryCount = 0;
  job.proxyConnectionFailureCount = 0;
  job.proxySessionAttemptIds.clear();
  job.proxyAttemptParserTail = "";
  appendJobLog(job, `[proxy] 当前代理${previousProxyTag}网络重试已结束，随机切换代理 ${job.attemptedProxyUrls.size}/${MAX_JOB_PROXIES}（${formatProxyHostPort(proxyUrl)}）。\n`);
  return true;
}

async function restartAfterProxyRisk(job, options = {}) {
  if (job.proxyRiskRestarting || isTerminalStatus(job.status)) return;
  job.proxyRiskRestarting = true;
  const mode = job.runMode || job.queuedMode || "full";
  try {
    const proxyUrl = (mode === "full" && job.fallbackProxyUrl) || job.proxyUrl;
    if (!proxyUrl) {
      if (job.directTlsFallbackAttempted) {
        finishProxyRiskRetries(job, "Cloudflare 安全校验未能完成，直连 TLS 指纹筛选已经使用过，请稍后重试");
        return;
      }
      job.directTlsFallbackAttempted = true;
      const fallbackProfile = await directTlsProfileProbe.resolve();
      appendJobLog(job, `[tls] Cloudflare 求解未完成，正在启用直连 TLS 指纹筛选兜底（${fallbackProfile}）。\n`);
    } else if (!proxySupportsSessionRotation(proxyUrl)) {
      if (options.connectionFailure) {
        await restartAfterNetworkError(job, { proxyExhaustedMessage: "当前代理没有可识别的会话编号，无法自动轮换；请更换代理配置后重试" });
        return;
      }
      finishProxyRiskRetries(
        job,
        "当前代理没有可识别的会话编号，无法自动轮换；请更换代理配置后重试",
      );
      return;
    }
    if ((job.proxyRiskRetryCount || 0) >= MAX_PROXY_RISK_RETRIES) {
      if (options.connectionFailure) {
        await restartAfterNetworkError(job, { proxyExhaustedMessage: `代理会话已自动更换 ${MAX_PROXY_RISK_RETRIES} 次，仍然无法连接` });
        return;
      }
      finishProxyRiskRetries(job, `代理会话已自动更换 ${MAX_PROXY_RISK_RETRIES} 次，仍然触发安全校验`);
      return;
    }
    if (options.connectionFailure) {
      job.proxyConnectionFailureCount = (job.proxyConnectionFailureCount || 0) + 1;
      if (job.proxyConnectionFailureCount >= MAX_PROXY_CONNECTION_FAILURES) {
        await restartAfterNetworkError(job, { proxyExhaustedMessage: `代理连接连续失败 ${MAX_PROXY_CONNECTION_FAILURES} 次，已停止自动重试` });
        return;
      }
    }

    stopMailPolling(job);
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    const restartRunId = job.runId;
    job.child?.kill("SIGTERM");
    job.child = null;
    if (mode === "full") await removePrivateFile(job.checkpointPath);
    job.parserTail = "";
    job.lastError = null;
    job.currentPhone = null;
    job.phoneError = null;
    job.securityCheckRequired = false;
    job.restartRequired = false;
    const proxyTag = formatProxyTag(proxyUrl);
    appendJobLog(
      job,
      options.connectionFailure
        ? `[proxy] 代理${proxyTag}连接失败，HTTP 检测次数仍为 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}；连接失败 ${job.proxyConnectionFailureCount}/${MAX_PROXY_CONNECTION_FAILURES}。\n`
        : `[proxy] 登录阶段触发安全校验${proxyTag}，已使用 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个代理会话，正在继续更换。\n`,
    );
    if (options.connectionFailure) {
      const retryDelay = Math.min(
        PROXY_CONNECTION_RETRY_MAX_MS,
        PROXY_CONNECTION_RETRY_BASE_MS * (2 ** Math.min(job.proxyConnectionFailureCount - 1, 4)),
      );
      job.status = "starting";
      job.prompt = `代理连接失败，${Math.ceil(retryDelay / 1_000)} 秒后更换会话`;
      touch(job);
      await saveJobMetadata(job);
      await delay(retryDelay);
      if (job.runId !== restartRunId || isTerminalStatus(job.status)) return;
    }
    job.proxyRiskRestarting = false;
    enqueueJob(
      job,
      mode,
      options.connectionFailure
        ? `代理连接失败，正在更换会话；HTTP 检测次数仍为 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES}`
        : `代理触发安全校验，已使用 ${job.proxyRiskRetryCount}/${MAX_PROXY_RISK_RETRIES} 个代理会话`,
    );
  } finally {
    job.proxyRiskRestarting = false;
  }
}

function finishProxyRiskRetries(job, message) {
  job.proxyRiskRestarting = false;
  clearJobProxyRotation(job);
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    restoreTotpSetupFailure(job, message);
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    restorePasswordAddFailure(job, message);
    scheduleQueuedJobs();
    return;
  }
  if (job.resultSaved) {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，自动更换代理未能完成本次操作";
    job.lastError = message;
    job.runMode = null;
    job.child?.kill("SIGTERM");
    job.child = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    scheduleQueuedJobs();
    return;
  }
  failJob(job, message);
  job.child?.kill("SIGTERM");
  job.child = null;
  scheduleQueuedJobs();
}

async function restartAfterNetworkError(job, options = {}) {
  if (job.networkRetryRestarting || isTerminalStatus(job.status)) return;
  job.networkRetryRestarting = true;
  const mode = job.runMode || job.queuedMode || "full";
  try {
    let switched = false;
    if (options.proxyExhaustedMessage || (job.networkRetryCount || 0) >= MAX_NETWORK_RETRIES) {
      switched = await selectNextJobProxy(job, mode);
      if (!switched) {
        if (options.proxyExhaustedMessage) finishProxyRiskRetries(job, options.proxyExhaustedMessage);
        else finishNetworkRetries(job, `网络连接连续失败，已自动重试 ${MAX_NETWORK_RETRIES} 次，仍未完成登录`);
        return;
      }
    }
    if (!switched) job.networkRetryCount = (job.networkRetryCount || 0) + 1;
    stopMailPolling(job);
    stopSmsPolling(job);
    releaseSmsNumber(job, "idle");
    job.queueRunId = null;
    job.runId = crypto.randomUUID();
    const restartRunId = job.runId;
    job.child?.kill("SIGTERM");
    job.child = null;
    if (switched) {
      await removePrivateFile(job.checkpointPath);
      job.loginCheckpointAvailable = false;
    }
    if (job.runId !== restartRunId || isTerminalStatus(job.status)) return;
    job.parserTail = "";
    job.lastError = null;
    job.currentPhone = null;
    job.phoneError = null;
    job.securityCheckRequired = false;
    job.restartRequired = false;
    const currentProxyTag = formatProxyTag(activeJobProxyUrl(job, mode));
    if (!switched) appendJobLog(job, `[network] 网络连接错误，正在自动重试登录流程（${job.networkRetryCount}/${MAX_NETWORK_RETRIES}）${currentProxyTag}。\n`);
    job.status = "starting";
    job.prompt = switched
      ? `正在使用第 ${job.attemptedProxyUrls.size}/${MAX_JOB_PROXIES} 个代理重新登录`
      : `网络连接错误，正在自动重试（${job.networkRetryCount}/${MAX_NETWORK_RETRIES}）`;
    await saveJobMetadata(job);
    enqueueJob(job, mode, job.prompt);
  } finally {
    job.networkRetryRestarting = false;
  }
}

function finishNetworkRetries(job, message) {
  job.networkRetryRestarting = false;
  clearJobProxyRotation(job);
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    restoreTotpSetupFailure(job, message);
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    restorePasswordAddFailure(job, message);
    scheduleQueuedJobs();
    return;
  }
  if (job.resultSaved) {
    job.status = "completed";
    job.prompt = "原授权文件仍然可用，网络错误自动重试未完成本次操作";
    job.lastError = message;
    job.runMode = null;
    job.child?.kill("SIGTERM");
    job.child = null;
    touch(job);
    void saveJobMetadata(job).catch(() => {});
    scheduleQueuedJobs();
    return;
  }
  failJob(job, message);
  job.child?.kill("SIGTERM");
  job.child = null;
  scheduleQueuedJobs();
}

function requireReauthorization(job, message) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "reauth_required";
  clearJobProxyRotation(job);
  job.prompt = "登录状态已失效，需要重新授权";
  job.lastError = message;
  job.phoneError = null;
  job.restartRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
}

function requireBrowserSecurityCheck(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "手机号绑定需要浏览器安全校验";
  job.lastError = "邮箱登录已经成功，但服务端拒绝了本次纯协议短信请求；可以手动重试，若仍被拒绝则需要稍后再试";
  job.phoneError = null;
  job.securityCheckRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
}

function requireProfileSecurityCheck(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "账号资料创建需要安全校验";
  job.lastError = "邮箱验证码已经通过，但账号资料创建仍被 Sentinel 安全校验拒绝；可以点击重新授权再次生成动态校验令牌";
  job.phoneError = null;
  job.securityCheckRequired = true;
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function failAccountProfileRequired(job) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  job.prompt = "账号注册资料未完成";
  job.lastError = "邮箱验证已经成功，但该邮箱还没有完成账号资料填写。请先在官方页面完成姓名和出生日期后再重新授权。";
  job.phoneError = null;
  job.child?.kill("SIGTERM");
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function markResumeAvailable(job, reason = "登录流程中断") {
  stopMailPolling(job);
  stopSmsPolling(job);
  if (job.fallbackProxyUrl || job.discardLoginCheckpoint) {
    failJob(job, `${reason}，备用代理的登录检查点不可用于原绑定，请重新登录`);
    return;
  }
  job.status = "resume_available";
  job.prompt = "邮箱登录检查点仍然有效，可以继续手机号绑定";
  job.lastError = `${reason}，继续时会优先恢复已保存状态；状态失效才重新获取邮箱验证码`;
  job.child = null;
  job.currentPhone = null;
  job.loginCheckpointAvailable = true;
  touch(job);
}

function friendlyPhoneError(message) {
  const text = String(message || "");
  if (/suspicious behavior/i.test(text)) return "该手机号触发了风控，请更换手机号或稍后重试";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) return "短信发送过于频繁，请稍后重试或更换手机号";
  if (/already|used|unsupported|invalid phone/i.test(text)) return "该手机号不可用或已被使用，请更换手机号";
  return "短信验证码发送失败，请更换手机号后重试";
}

function extractResponseMessage(value) {
  const text = String(value || "").trim();
  const jsonAt = text.indexOf("{");
  if (jsonAt >= 0) {
    try {
      const payload = JSON.parse(text.slice(jsonAt));
      const message = payload?.error?.message || payload?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {}
  }
  const match = text.match(/"message"\s*:\s*"((?:\\.|[^"\\])*)"/i);
  if (match) {
    try {
      return JSON.parse(`"${match[1]}"`).trim();
    } catch {
      return match[1].replace(/\\"/g, '"').replace(/\\n/g, "\n").trim();
    }
  }
  return text;
}

function friendlyPhoneOtpError(message) {
  const text = String(message || "");
  if (/phone_recently_used|phone number was recently used/i.test(text)) {
    return "该手机号近期已被使用，已停止重复提交，请更换手机号";
  }
  if (/phone_number_in_use|phone number already in use/i.test(text)) {
    return "该手机号已绑定其他账号，请更换手机号";
  }
  if (/expired/i.test(text)) return "手机验证码已过期，请重新发送或更换手机号";
  if (/too many|rate.?limit|HTTP 429/i.test(text)) {
    return "验证次数过多，已停止自动提交，请稍后更换手机号";
  }
  return "手机验证码不正确，请重新输入；也可以重新发送或更换手机号";
}

function shouldChangePhoneAfterOtpFailure(message) {
  return /phone_recently_used|phone number was recently used|phone_number_in_use|phone number already in use|too many|rate.?limit|HTTP 429/i
    .test(String(message || ""));
}

function acquireCustomSmsEntry(entries) {
  const poolKey = crypto.createHash("sha256")
    .update(JSON.stringify(entries))
    .digest("base64url");
  const nextIndex = customSmsPoolPositions.get(poolKey) || 0;
  if (nextIndex >= entries.length) return null;
  customSmsPoolPositions.set(poolKey, nextIndex + 1);
  return entries[nextIndex];
}

async function acquireSmsNumber(job, providerId, config) {
  requireStage(job, "phone");
  if (job.smsStatus === "requesting") throw httpError(409, "正在获取手机号，请不要重复提交");

  let smsClient;
  try {
    smsClient = createSmsProvider(providerId, config, {
      lubanApiBase: process.env.LUBAN_SMS_API_BASE,
      smsBowerApiBase: process.env.SMSBOWER_API_BASE,
      acquireCustomSmsEntry,
    });
  } catch (error) {
    throw httpError(400, safeSmsProviderError(error, config?.apiKey));
  }

  releaseSmsNumber(job, "idle");
  job.smsClient = smsClient;
  job.smsProviderId = smsClient.id;
  job.smsProviderName = smsClient.name;
  job.smsServiceLabel = smsClient.serviceLabel;
  job.smsStatus = "requesting";
  job.smsError = null;
  touch(job);

  let order;
  try {
    order = await smsClient.getNumber();
    if (job.status !== "phone" || !job.child) {
      void smsClient.release(order.requestId).catch(() => {});
      throw httpError(409, "任务已经不在手机号输入步骤，平台号码已释放");
    }
    job.smsOrderId = order.requestId;
    job.smsNumber = order.number;
    job.smsStatus = "number_acquired";
    job.smsError = null;
    await saveJobMetadata(job);
    appendJobLog(job, `[sms] 已从 ${smsClient.name} 获取手机号并提交，等待短信发送结果。\n`);
    await submitJobInput(job, { action: "phone", value: order.number }, { source: "sms-provider" });
  } catch (error) {
    if (order?.requestId && job.smsOrderId === order.requestId) releaseSmsNumber(job, "error");
    if (job.status === "phone") {
      job.smsStatus = "error";
      job.smsError = safeSmsProviderError(error, smsClient.apiKey);
      if (!order) job.smsClient = null;
      touch(job);
    }
    if (error?.status) throw error;
    throw httpError(502, safeSmsProviderError(error, smsClient.apiKey));
  } finally {
    // A failed automatic number acquisition leaves the job at the same input stage, so re-evaluate the manual-input policy.
    if (job.runMode === "full" && job.status === "phone" && job.child) armInputWaitTimeout(job);
  }
}

async function beginSmsPolling(job) {
  if (
    !job.smsClient
    || !job.smsOrderId
    || job.smsPollToken
    || job.status !== "phone_otp"
    || !["number_acquired", "waiting_sms"].includes(job.smsStatus)
  ) return;
  const pollToken = crypto.randomUUID();
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  const startedAt = Date.now();
  job.smsPollToken = pollToken;
  job.smsStatus = "waiting_sms";
  job.smsError = null;
  touch(job);

  try {
    if (smsClient.markReady) {
      await smsClient.markReady(requestId).catch((error) => {
        appendJobLog(job, `[sms] ${smsClient.name} 更新号码就绪状态失败：${safeSmsProviderError(error)}\n`);
      });
    }
    while (
      job.smsPollToken === pollToken &&
      job.smsOrderId === requestId &&
      job.status === "phone_otp" &&
      job.child &&
      Date.now() - startedAt < SMS_POLL_TIMEOUT_MS
    ) {
      try {
        const result = await smsClient.getSms(requestId);
        if (job.smsPollToken !== pollToken || job.status !== "phone_otp" || !job.child) return;
        if (result.status === "received") {
          if (job.smsLastSubmittedCode === result.code) {
            job.smsStatus = "error";
            job.smsError = "接码平台仍返回已提交过的验证码，已停止重复提交";
            appendJobLog(job, `[sms] ${smsClient.name} 返回了已提交过的验证码，已停止本次自动轮询。\n`);
            touch(job);
            return;
          }
          job.smsLastSubmittedCode = result.code;
          job.smsStatus = "submitting";
          job.smsError = null;
          appendJobLog(job, `[sms] 已从 ${smsClient.name} 获取短信验证码并自动提交。\n`);
          await submitJobInput(job, { action: "phone_otp", value: result.code }, { source: "sms-provider" });
          return;
        }
        job.smsStatus = "waiting_sms";
        job.smsError = null;
      } catch (error) {
        if (job.smsPollToken !== pollToken) return;
        if (error?.terminal) {
          job.smsStatus = "error";
          job.smsError = `${safeSmsProviderError(error)}，可以手动输入验证码或更换手机号`;
          touch(job);
          return;
        }
        job.smsStatus = "waiting_sms";
        job.smsError = `${safeSmsProviderError(error)}，正在自动重试`;
        touch(job);
      }
      await delay(SMS_POLL_INTERVAL_MS);
    }

    if (job.smsPollToken === pollToken && job.status === "phone_otp") {
      job.smsStatus = "error";
      job.smsError = "等待平台短信超时，可以手动输入验证码或更换手机号";
      touch(job);
    }
  } finally {
    if (job.smsPollToken === pollToken) {
      job.smsPollToken = null;
      touch(job);
      if (job.runMode === "full" && job.status === "phone_otp" && job.child) armInputWaitTimeout(job);
    }
  }
}

function stopSmsPolling(job) {
  job.smsPollToken = null;
}

function releaseSmsNumber(job, nextStatus = "idle", errorMessage = null) {
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  const providerName = job.smsProviderName || smsClient?.name || "接码平台";
  stopSmsPolling(job);
  job.smsOrderId = null;
  job.smsNumber = null;
  job.smsClient = null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = nextStatus;
  job.smsError = errorMessage;
  if (nextStatus === "idle") {
    job.smsProviderId = null;
    job.smsProviderName = null;
    job.smsServiceLabel = null;
  }
  if (requestId && smsClient) {
    void smsClient.release(requestId).catch(() => {
      appendJobLog(job, `[sms] ${providerName} 号码释放请求失败，请在平台控制台检查订单。\n`);
    });
  }
  if (job.outputPath) void saveJobMetadata(job).catch(() => {});
}

function completeSmsNumber(job) {
  const requestId = job.smsOrderId;
  const smsClient = job.smsClient;
  if (!requestId || !smsClient) return;
  stopSmsPolling(job);
  job.smsOrderId = null;
  job.smsClient = null;
  job.smsLastSubmittedCode = null;
  job.smsStatus = "completed";
  job.smsError = null;
  appendJobLog(job, `[sms] 手机验证码已通过，正在完成 ${smsClient.name} 订单。\n`);
  if (smsClient.complete) {
    void smsClient.complete(requestId).catch((error) => {
      appendJobLog(job, `[sms] ${smsClient.name} 完成订单失败：${safeSmsProviderError(error)}\n`);
      touch(job);
    });
  }
  touch(job);
  if (job.outputPath) void saveJobMetadata(job).catch(() => {});
}

function newSmsState() {
  return {
    smsProviderId: null,
    smsProviderName: null,
    smsServiceLabel: null,
    smsOrderId: null,
    smsNumber: null,
    smsClient: null,
    smsStatus: "idle",
    smsError: null,
    smsPollToken: null,
    smsLastSubmittedCode: null,
  };
}

function restoredSmsState(metadata = {}) {
  const orderId = metadata.sms_order_id || metadata.luban_request_id;
  const number = metadata.sms_number || metadata.luban_number;
  if (!orderId || !number) return newSmsState();
  return {
    smsProviderId: metadata.sms_provider_id || "luban",
    smsProviderName: metadata.sms_provider_name || (metadata.sms_provider_id === "smsbower" ? "SMSBower" : "LubanSMS"),
    smsServiceLabel: metadata.sms_service_label || metadata.luban_service_id || null,
    smsOrderId: String(orderId),
    smsNumber: String(number),
    smsClient: null,
    smsStatus: "error",
    smsError: "服务重启后已停止自动收短信，可手动输入验证码或换号",
    smsPollToken: null,
    smsLastSubmittedCode: null,
  };
}

function safeSmsProviderError(error, apiKey = "") {
  let message = String(error?.message || "接码平台请求失败");
  if (apiKey) message = message.replaceAll(apiKey, "<已隐藏密钥>");
  return message
    .replace(/apikey=[^&\s]+/gi, "apikey=<已隐藏>")
    .replace(/api_key=[^&\s]+/gi, "api_key=<已隐藏>")
    .replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 220);
}

async function submitJobInput(job, body, options = {}) {
  if (!job.child || !isActive(job.status)) {
    throw httpError(409, "This login flow is not waiting for input");
  }
  const action = String(body.action || "");
  const rawValue = String(body.value || "");
  const value = rawValue.trim();
  let inputValue = "";

  if (action === "password") {
    requireStage(job, "password");
    if (!rawValue) throw httpError(400, "密码不能为空");
    await saveStoredLoginCredentials(job.email, {
      password: rawValue,
      totpSecret: job.totpSecret,
      proxyUrl: job.proxyUrl,
    });
    job.loginMode = "password";
    job.password = rawValue;
    job.hasPasswordCredential = true;
    markAuthorizationManual(job, "password");
    await saveJobMetadata(job);
    inputValue = rawValue;
    setStage(job, "working", "正在验证账号密码");
  } else if (action === "mfa_otp") {
    requireStage(job, "mfa_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "2FA 验证码必须是 6 位数字");
    inputValue = value;
    markAuthorizationManual(job, "mfa");
    setStage(job, "working", "正在验证 2FA 验证码");
  } else if (action === "totp_setup_otp") {
    requireStage(job, "totp_setup_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "设置 2FA 的验证码必须是 6 位数字");
    inputValue = value;
    setStage(job, "working", "正在激活新的 2FA");
  } else if (action === "email_otp") {
    requireStage(job, "email_otp");
    if (!/^\d{6}$/.test(value)) throw httpError(400, "Email code must be 6 digits");
    stopMailPolling(job);
    job.parserTail = "";
    markAuthorizationManual(job, "emailOtp");
    inputValue = value;
    setStage(job, "working", "正在验证邮箱验证码");
  } else if (action === "resend_email") {
    requireStage(job, "email_otp");
    stopMailPolling(job);
    job.mailPollResendCount = 0;
    job.mailPollCycleStartedAt = null;
    job.parserTail = "";
    inputValue = "r";
    setStage(job, "working", "正在重新发送邮箱验证码");
  } else if (action === "phone") {
    requireStage(job, "phone");
    if (!/^\+[1-9]\d{6,14}$/.test(value)) throw httpError(400, "Phone number must use E.164 format, for example +60123456789");
    if (options.source !== "sms-provider") releaseSmsNumber(job, "idle");
    job.currentPhone = value;
    job.phoneError = null;
    inputValue = value;
    setStage(job, "working", `正在向 ${value} 发送手机验证码`);
  } else if (action === "phone_otp") {
    requireStage(job, "phone_otp");
    if (!/^\d{4,8}$/.test(value)) throw httpError(400, "Phone code must be 4 to 8 digits");
    stopSmsPolling(job);
    if (job.smsOrderId) job.smsStatus = options.source === "sms-provider" ? "submitted" : "manual_submitted";
    job.phoneError = null;
    inputValue = value;
    setStage(job, "working", "正在验证手机验证码");
  } else if (action === "resend_phone") {
    requireStage(job, "phone_otp");
    stopSmsPolling(job);
    if (job.smsOrderId) job.smsStatus = "number_acquired";
    job.phoneError = null;
    inputValue = "r";
    setStage(job, "working", job.currentPhone ? `正在向 ${job.currentPhone} 重新发送验证码` : "正在重新发送手机验证码");
  } else if (action === "change_phone") {
    requireStage(job, "phone_otp");
    const preservedPhoneError = options.preservePhoneError ? job.phoneError : null;
    releaseSmsNumber(
      job,
      options.preservePhoneError ? "error" : "idle",
      options.preservePhoneError ? preservedPhoneError : null,
    );
    job.currentPhone = null;
    job.phoneError = preservedPhoneError;
    inputValue = "p";
    setStage(
      job,
      "working",
      options.preservePhoneError ? "当前手机号不可用，正在返回换号步骤" : "正在返回手机号输入",
    );
  } else {
    throw httpError(400, "Unsupported input action");
  }

  job.parserTail = "";
  job.child.stdin.write(`${inputValue}\n`);
  touch(job);
}

async function cancelJob(job) {
  if (!isActive(job.status)) return;
  if (job.runMode === "totp_setup" || job.queuedMode === "totp_setup") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishTotpSetup(job, 1, "SIGTERM");
    if (!job.totpKnownEnabled) {
      job.prompt = job.resultSaved
        ? "授权文件仍然可用，2FA 设置已取消"
        : "2FA 设置已取消，原登录检查点仍可继续";
      job.totpSetupError = "用户取消了本次 2FA 设置";
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  if (job.runMode === "password_add" || job.queuedMode === "password_add") {
    stopMailPolling(job);
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    await finishPasswordAdd(job, 1, "SIGTERM");
    if (job.passwordAddError) {
      job.prompt = "原授权文件仍可使用，添加密码已取消";
      job.passwordAddError = "用户取消了本次添加密码";
      touch(job);
      await saveJobMetadata(job);
    }
    scheduleQueuedJobs();
    return;
  }
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "canceled";
  clearJobProxyRotation(job);
  job.prompt = "流程已取消";
  job.child?.kill("SIGTERM");
  job.child = null;
  await finishSub2ApiAutoRepairFailure(job);
  touch(job);
  void saveJobMetadata(job).catch(() => {});
  scheduleQueuedJobs();
}

async function cancelAllJobs() {
  const activeJobs = [...jobs.values()].filter((job) => isActive(job.status));
  if (!activeJobs.length) return 0;
  queueSchedulingPaused = true;
  try {
    await Promise.all(activeJobs.map((job) => withEmailJobLock(job.email, () => cancelJob(job))));
    await Promise.all(activeJobs.map((job) => saveJobMetadata(job)));
  } finally {
    queueSchedulingPaused = false;
  }
  scheduleQueuedJobs();
  return activeJobs.length;
}

async function downloadResult(res, job) {
  if (!job.resultSaved || !(await fileExists(job.outputPath))) {
    sendJson(res, 409, { error: "The sub2api import file is not ready" });
    return;
  }
  const safeEmail = job.email.replace(/[^a-zA-Z0-9@._+-]/g, "_");
  const raw = await fsPromises.readFile(job.outputPath);
  let data = raw;
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed?.type === "sub2api-data" && Array.isArray(parsed.accounts)) {
      parsed.accounts = parsed.accounts.map(enrichSub2ApiAccountSubscription);
      data = Buffer.from(`${JSON.stringify(parsed, null, 2)}\n`);
    }
  } catch {}
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="${safeEmail}-sub2api-import-oauth-${downloadTimestamp()}.json"`,
    "content-length": data.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(data);
}

async function downloadBatchResult(res, ids) {
  if (!Array.isArray(ids) || ids.length === 0) {
    throw httpError(400, "请至少选择一个已完成任务");
  }
  const uniqueIds = [...new Set(ids.map((id) => String(id)))];
  if (uniqueIds.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多下载 ${MAX_BATCH_JOBS} 个账号`);

  const selected = uniqueIds.map((id) => jobs.get(id));
  if (selected.some((job) => !job)) throw httpError(404, "部分任务不存在，请刷新页面后重试");
  const downloadable = selected.filter((job) => job.resultSaved);
  if (downloadable.length === 0) throw httpError(409, "选中的任务里没有已完成的导入文件");

  const accounts = [];
  const proxies = [];
  for (const job of downloadable) {
    if (!(await fileExists(job.outputPath))) throw httpError(409, `${job.email} 的导入文件不存在`);
    const data = JSON.parse(await fsPromises.readFile(job.outputPath, "utf8"));
    if (data.type !== "sub2api-data" || !Array.isArray(data.accounts)) {
      throw httpError(409, `${job.email} 的导入文件格式不正确`);
    }
    accounts.push(...data.accounts.map(enrichSub2ApiAccountSubscription));
    if (Array.isArray(data.proxies)) proxies.push(...data.proxies);
  }

  const payload = Buffer.from(`${JSON.stringify({
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: uniqueByJson(proxies),
    accounts,
  }, null, 2)}\n`);
  res.writeHead(200, {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": `attachment; filename="sub2api-import-oauth-${accounts.length}-accounts-${downloadTimestamp()}.json"`,
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

async function buildSub2ApiUploadPayload(downloadable) {
  const accounts = [];
  const proxies = [];
  for (const job of downloadable) {
    if (!(await fileExists(job.outputPath))) throw httpError(409, `${job.email} 的导入文件不存在`);
    const data = JSON.parse(await fsPromises.readFile(job.outputPath, "utf8"));
    if (data.type !== "sub2api-data" || !Array.isArray(data.accounts)) {
      throw httpError(409, `${job.email} 的导入文件格式不正确`);
    }
    accounts.push(...data.accounts.map(enrichSub2ApiAccountSubscription));
    if (Array.isArray(data.proxies)) proxies.push(...data.proxies);
  }
  return {
    type: "sub2api-data",
    version: 1,
    exported_at: new Date().toISOString(),
    proxies: uniqueByJson(proxies),
    accounts,
  };
}

function normalizeSub2ApiConfig(value) {
  const config = value && typeof value === "object" ? value : {};
  const baseUrl = String(config.baseUrl || "").trim().replace(/\/+$/, "");
  const adminApiKey = String(config.adminApiKey || "").trim();
  if (!baseUrl) throw httpError(400, "请填写 Sub2API 后端地址");
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw httpError(400, "Sub2API 后端地址格式不正确");
  }
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw httpError(400, "Sub2API 后端地址必须使用 HTTP 或 HTTPS");
  }
  if (!adminApiKey || adminApiKey.length > 512 || /[\r\n]/.test(adminApiKey)) {
    throw httpError(400, "请填写有效的 Sub2API 管理员 API Key");
  }
  const rawGroupIds = Array.isArray(config.groupIds)
    ? config.groupIds
    : String(config.groupId || "").trim() ? [config.groupId] : [];
  const groupIds = [...new Set(rawGroupIds.map((value) => String(value).trim()).filter(Boolean))].map((value) => {
    if (!/^\d+$/.test(value) || Number(value) <= 0 || Number(value) > Number.MAX_SAFE_INTEGER) {
      throw httpError(400, "目标号池 ID 无效");
    }
    return Number(value);
  });
  const proxyText = String(config.proxyId || "").trim();
  if (proxyText && proxyText !== "0" && (!/^\d+$/.test(proxyText) || Number(proxyText) <= 0 || Number(proxyText) > Number.MAX_SAFE_INTEGER)) {
    throw httpError(400, "代理 ID 无效");
  }
  const proxyId = proxyText && proxyText !== "0" ? Number(proxyText) : 0;
  const concurrency = parseOptionalSub2ApiInteger(config.concurrency, "并发数", 0, 10000);
  const loadFactor = parseOptionalSub2ApiInteger(config.loadFactor, "负载因子", 0, 10000);
  const priority = parseOptionalSub2ApiInteger(config.priority, "优先级", 0, 10000);
  const modelWhitelist = parseSub2ApiModelWhitelist(config.modelWhitelist);
  const rateLimitModels = parseSub2ApiModelWhitelist(config.rateLimitModels);
  const rateLimitEnabled = parseSub2ApiRateLimitEnabled(config);
  const planMonitorWindows = parseSub2ApiPlanMonitorWindows(config.planMonitorWindows);
  const planMonitorWindowSchedules = parseSub2ApiPlanMonitorWindowSchedules(config.planMonitorWindowSchedules);
  const codexFingerprintMode = String(config.codexFingerprintMode || "session").trim().toLowerCase();
  if (!["off", "device", "session", "full"].includes(codexFingerprintMode)) {
    throw httpError(400, "Codex 指纹收敛模式无效");
  }
  // 解析自定义巡检间隔（分钟），留空时回退到默认配置
  const intervalMinutes = parseOptionalSub2ApiInteger(config.intervalMinutes, "自动巡检间隔（分钟）", MIN_SUB2API_MONITOR_INTERVAL_MINUTES, MAX_SUB2API_MONITOR_INTERVAL_MINUTES);
  return { baseUrl, adminApiKey, groupIds, proxyId, concurrency, loadFactor, priority, modelWhitelist, rateLimitModels, rateLimitEnabled, planMonitorWindows, planMonitorWindowSchedules, codexFingerprintMode, intervalMinutes };
}

function parseSub2ApiRateLimitEnabled(config) {
  // 新配置使用显式开关；旧配置只保存了分钟窗口，有窗口即视为开启
  if (config.rateLimitEnabled !== undefined && config.rateLimitEnabled !== null && config.rateLimitEnabled !== "") {
    return config.rateLimitEnabled === true || config.rateLimitEnabled === "true";
  }
  return Number(config.rateLimitMinutes) > 0;
}

function resolveSub2ApiConfig(value) {
  // 其他设备无需拿到管理员密钥：未提交 Key 时沿用服务端已保存的配置
  const config = value && typeof value === "object" ? { ...value } : {};
  if (!String(config.adminApiKey || "").trim() && sub2ApiMonitorConfig?.adminApiKey) {
    config.adminApiKey = sub2ApiMonitorConfig.adminApiKey;
  }
  return normalizeSub2ApiConfig(config);
}

function readDurationEnv(name, fallback, minimum) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= minimum ? value : fallback;
}

function parseOptionalSub2ApiInteger(value, label, min, max) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) throw httpError(400, `${label}必须是数字`);
  const parsed = Number(text);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw httpError(400, `${label}范围必须是 ${min} 到 ${max}`);
  return parsed;
}

function parseSub2ApiModelWhitelist(value) {
  const models = String(value || "")
    .split(/[\r\n,]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (models.length > 200) throw httpError(400, "支持模型最多填写 200 个");
  if (models.some((model) => model.length > 200 || /[\r\n]/.test(model))) throw httpError(400, "支持模型名称格式不正确");
  return [...new Set(models)];
}

function parseSub2ApiPlanMonitorWindows(value) {
  // 每行一个 plan_type=小时，default 表示未匹配 plan_type 时的默认窗口；留空表示不限制创建时间
  const windows = Object.create(null);
  // 持久化及 API 回传使用对象，网页输入使用文本，两种格式统一校验。
  const text = value && typeof value === "object" && !Array.isArray(value)
    ? Object.entries(value).map(([planType, hours]) => `${planType}=${hours}`).join("\n")
    : String(value || "");
  const lines = text
    .split(/[\r\n]+/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (lines.length > 100) throw httpError(400, "按 plan_type 的巡查窗口最多填写 100 行");
  for (const line of lines) {
    const match = /^([a-z0-9_-]{1,64})\s*=\s*(\d{1,5})$/i.exec(line);
    if (!match) throw httpError(400, `巡查窗口格式不正确：${line.slice(0, 80)}，请写成 plan_type=小时`);
    const hours = Number(match[2]);
    if (!Number.isSafeInteger(hours) || hours < 1 || hours > 8760) {
      throw httpError(400, "巡查窗口小时数必须是 1 到 8760 之间的整数");
    }
    windows[match[1].toLowerCase()] = hours;
  }
  return windows;
}

function parseSub2ApiPlanMonitorWindowSchedules(value) {
  // 文本用于设置界面，结构化列表用于 API 与持久化；跨午夜区间拆成两段检查重叠。
  if (value != null && typeof value !== "string" && !Array.isArray(value)) {
    throw httpError(400, "巡检时段覆盖必须是文本或规则列表");
  }
  const entries = Array.isArray(value) ? value : String(value || "").split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  if (entries.length > 100) throw httpError(400, "巡检时段覆盖最多填写 100 条");
  const rangesByPlan = new Map();
  return entries.map((entry) => {
    let rule = entry;
    if (typeof entry === "string") {
      const match = /^([a-z0-9_-]{1,64})\s*@\s*(\d{2}:\d{2})\s*-\s*(\d{2}:\d{2})\s*=\s*(\d{1,5})$/i.exec(entry);
      if (!match) throw httpError(400, `巡检时段格式不正确：${entry.slice(0, 80)}，请写成 plan_type@HH:MM-HH:MM=小时`);
      rule = { planType: match[1], start: match[2], end: match[3], hours: Number(match[4]) };
    }
    const planType = String(rule?.planType || "").trim().toLowerCase();
    const start = String(rule?.start || "").trim();
    const end = String(rule?.end || "").trim();
    const hours = rule?.hours;
    if (!/^[a-z0-9_-]{1,64}$/.test(planType)) throw httpError(400, "巡检时段的 plan_type 格式不正确");
    if (![start, end].every((time) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) || start === end) {
      throw httpError(400, "巡检时段时间必须为 00:00 到 23:59，且开始与结束时间不能相同");
    }
    if (!Number.isSafeInteger(hours) || hours < 1 || hours > 8760) {
      throw httpError(400, "巡检时段窗口小时数必须是 1 到 8760 之间的整数");
    }
    const startMinute = sub2ApiMonitorTimeMinutes(start);
    const endMinute = sub2ApiMonitorTimeMinutes(end);
    const ranges = startMinute < endMinute ? [[startMinute, endMinute]] : [[startMinute, 1440], [0, endMinute]];
    const previous = rangesByPlan.get(planType) || [];
    if (ranges.some(([from, to]) => previous.some(([otherFrom, otherTo]) => from < otherTo && otherFrom < to))) {
      throw httpError(400, `${planType} 的巡检时段不能重叠`);
    }
    rangesByPlan.set(planType, [...previous, ...ranges]);
    return { planType, start, end, hours };
  });
}

function sub2ApiMonitorTimeMinutes(time) {
  const [hours, minutes] = time.split(":").map(Number);
  return hours * 60 + minutes;
}

function resolveSub2ApiPlanMonitorWindows(windows, schedules, now) {
  if (!schedules?.length) return windows;
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Shanghai", hourCycle: "h23", hour: "2-digit", minute: "2-digit" }).format(now);
  const minute = sub2ApiMonitorTimeMinutes(time);
  const effective = Object.assign(Object.create(null), windows);
  for (const rule of schedules) {
    const start = sub2ApiMonitorTimeMinutes(rule.start);
    const end = sub2ApiMonitorTimeMinutes(rule.end);
    const matches = start < end ? minute >= start && minute < end : minute >= start || minute < end;
    if (matches) effective[rule.planType] = rule.hours;
  }
  return effective;
}

function requestSub2Api(config, endpoint, options = {}) {
  const requestPromise = performSub2ApiRequest(config, endpoint, options);
  sub2ApiRequestPromises.add(requestPromise);
  void requestPromise.then(
    () => sub2ApiRequestPromises.delete(requestPromise),
    () => sub2ApiRequestPromises.delete(requestPromise),
  );
  return requestPromise;
}

async function performSub2ApiRequest(config, endpoint, options = {}) {
  const controller = new AbortController();
  sub2ApiRequestControllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), 120_000);
  try {
    const response = await fetch(`${config.baseUrl}${endpoint}`, {
      ...options,
      redirect: "manual",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "x-api-key": config.adminApiKey,
        ...(options.headers || {}),
      },
    });
    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message = sub2ApiResponseMessage(payload, text).slice(0, 500);
      const error = httpError(502, `Sub2API 返回 HTTP ${response.status}${message ? `：${message}` : ""}`);
      error.remoteStatus = response.status;
      throw error;
    }
    return payload;
  } catch (error) {
    if (error?.status) throw error;
    if (error?.name === "AbortError") {
      throw httpError(shuttingDown ? 503 : 504, shuttingDown ? "Sub2API 请求已因服务关闭而取消" : "Sub2API 请求超时");
    }
    throw httpError(502, `无法连接 Sub2API 后端：${error.message}`);
  } finally {
    clearTimeout(timeout);
    sub2ApiRequestControllers.delete(controller);
  }
}

async function listSub2ApiGroups(config) {
  // 内部号池（openai）与混合号池（composite）都可能包含 Codex OAuth 账号，读取时一并返回并按 ID 去重。
  const platforms = ["openai", "composite"];
  const payloads = await Promise.all(
    platforms.map((platform) => requestSub2Api(config, `/api/v1/admin/groups/all?platform=${platform}`)),
  );
  const groups = [];
  const seen = new Set();
  for (const payload of payloads) {
    const items = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
    for (const group of items) {
      const id = Number(group?.id);
      if (!group || !Number.isInteger(id) || seen.has(id)) continue;
      seen.add(id);
      groups.push({ id, name: String(group.name || `号池 ${id}`), status: String(group.status || "active") });
    }
  }
  return groups;
}

function sub2ApiResponseMessage(payload, text) {
  const message = payload?.error?.message || payload?.message || payload?.error || "";
  return typeof message === "string" && message.trim()
    ? message.trim()
    : extractResponseMessage(text);
}

function normalizeTlsProfileSetting(value) {
  const text = String(value || "").trim().toLowerCase();
  if (!text || text === "default") return "";
  if (text === "auto" || /^chrome\d+[a-z]?$/.test(text)) return text;
  throw httpError(400, "TLS 指纹格式不正确，应为 auto、chromeNNN，或留空使用默认指纹");
}

function effectiveTlsProfile() {
  return tlsProfileSetting || String(process.env.TOSUB2_TLS_PROFILE || "").trim() || DEFAULT_TLS_PROFILE;
}

function syncDirectTlsProfileProbe() {
  const runtime = tlsProfileSetting && tlsProfileSetting !== "auto" ? tlsProfileSetting : null;
  const env = String(process.env.TOSUB2_TLS_PROFILE || "").trim();
  directTlsProfileProbe.profile = runtime || (env && env !== "auto" ? env : null);
}

async function loadTlsProfileConfiguration() {
  try {
    const saved = JSON.parse(await fsPromises.readFile(TLS_PROFILE_SETTING_PATH, "utf8"));
    tlsProfileSetting = normalizeTlsProfileSetting(saved.profile) || null;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`[warn] TLS 指纹配置无法读取：${String(error?.message || error).slice(0, 180)}`);
    }
    tlsProfileSetting = null;
  }
  syncDirectTlsProfileProbe();
}

async function persistTlsProfileConfiguration() {
  if (!tlsProfileSetting) {
    await fsPromises.rm(TLS_PROFILE_SETTING_PATH, { force: true });
    return;
  }
  const payload = {
    version: 1,
    profile: tlsProfileSetting,
    updated_at: new Date().toISOString(),
  };
  const tempPath = `${TLS_PROFILE_SETTING_PATH}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsPromises.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await fsPromises.rename(tempPath, TLS_PROFILE_SETTING_PATH);
}

async function loadConsoleApiKey() {
  try {
    const saved = JSON.parse(await fsPromises.readFile(CONSOLE_API_KEY_PATH, "utf8"));
    if (isValidConsoleApiKey(saved.apiKey)) {
      consoleApiKey = saved.apiKey;
      return;
    }
    console.warn("[warn] 外部访问密钥文件格式无效，已重新生成");
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`[warn] 外部访问密钥无法读取：${String(error?.message || error).slice(0, 180)}`);
    }
  }
  consoleApiKey = crypto.randomBytes(32).toString("base64url");
  const payload = {
    version: 1,
    apiKey: consoleApiKey,
    createdAt: new Date().toISOString(),
  };
  const tempPath = `${CONSOLE_API_KEY_PATH}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsPromises.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await fsPromises.rename(tempPath, CONSOLE_API_KEY_PATH);
  console.log(`[info] Generated external API key: ${CONSOLE_API_KEY_PATH}`);
}

function isValidConsoleApiKey(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32,128}$/.test(value);
}

function readRequestApiKey(req) {
  const direct = String(req.headers["x-api-key"] || "").trim();
  if (direct) return direct;
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ""));
  return match ? match[1].trim() : "";
}

function hasValidExternalApiKey(req) {
  if (!consoleApiKey) return false;
  const apiKey = readRequestApiKey(req);
  return Boolean(apiKey) && safeEqualText(apiKey, consoleApiKey);
}

async function loadConsoleSettings() {
  try {
    const saved = JSON.parse(await fsPromises.readFile(CONSOLE_SETTINGS_PATH, "utf8"));
    consoleSettings.accountProxyUrl = normalizeProxyUrl(saved.accountProxyUrl) || "";
    const migrating = !Array.isArray(saved.accountProxies);
    proxyPool.replace(migrating
      ? (consoleSettings.accountProxyUrl ? [{ proxyUrl: consoleSettings.accountProxyUrl }] : [])
      : saved.accountProxies, { restore: true });
    consoleSettings.accountProxyUrl = proxyPool.entries[0]?.proxyUrl || "";
    consoleSettings.smsSettings = normalizeConsoleSmsSettings(saved.smsSettings ?? null);
    consoleSettings.mailRequestConfig = saved.mailRequestConfig
      ? normalizeMailRequestConfig(saved.mailRequestConfig)
      : null;
    if (consoleSettings.mailRequestConfig) mailRequestConfig = consoleSettings.mailRequestConfig;
    if (migrating) await persistConsoleSettings();
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`[warn] 控制台配置无法读取：${String(error?.message || error).slice(0, 180)}`);
    }
  }
}

async function persistConsoleSettings() {
  const payload = {
    version: 2,
    accountProxyUrl: consoleSettings.accountProxyUrl || "",
    accountProxies: proxyPool.storedEntries(),
    smsSettings: consoleSettings.smsSettings || null,
    mailRequestConfig: consoleSettings.mailRequestConfig || null,
    updatedAt: new Date().toISOString(),
  };
  // 按状态变更顺序写入，避免并发检测与设置保存将旧快照写回磁盘。
  const write = settingsWritePromise.catch(() => {}).then(async () => {
    const tempPath = `${CONSOLE_SETTINGS_PATH}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      await fsPromises.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
      await fsPromises.rename(tempPath, CONSOLE_SETTINGS_PATH);
    } finally {
      await fsPromises.rm(tempPath, { force: true });
    }
  });
  settingsWritePromise = write;
  await write;
}

function publicConsoleSettings() {
  return {
    accountProxyUrl: consoleSettings.accountProxyUrl || "",
    accountProxies: proxyPool.snapshot(),
    nextCheckAt: proxyPool.nextCheckAt,
    smsSettings: consoleSettings.smsSettings || null,
    mailRequestConfig: consoleSettings.mailRequestConfig || null,
  };
}

function normalizeConsoleSmsSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const configs = value.configs;
  if (!configs || typeof configs !== "object" || Array.isArray(configs)) return null;
  if (Buffer.byteLength(JSON.stringify(value)) > 512 * 1024) {
    throw httpError(400, "接码配置内容过大");
  }
  return {
    selectedProviderId: String(value.selectedProviderId || "").trim(),
    configs,
  };
}

function resolveAccountProxyUrl(value) {
  const explicit = normalizeProxyUrl(value);
  if (explicit) return explicit;
  const available = proxyPool.availableUrls();
  if (available.length) return available[crypto.randomInt(available.length)];
  if (proxyPool.entries.length) throw httpError(409, "代理池没有可用代理，请先检测代理出口");
  return null;
}

async function loadSub2ApiMonitorConfiguration() {
  try {
    const saved = JSON.parse(await fsPromises.readFile(SUB2API_MONITOR_PATH, "utf8"));
    const config = normalizeSub2ApiConfig(saved.config);
    sub2ApiMonitorConfig = { ...config, enabled: saved.enabled === true };
    sub2ApiMonitorState.lastCheckAt = saved.state?.lastCheckAt || null;
    sub2ApiMonitorState.lastError = saved.state?.lastError || null;
    sub2ApiMonitorState.lastResult = saved.state?.lastResult && typeof saved.state.lastResult === "object"
      ? saved.state.lastResult
      : null;
  } catch (error) {
    if (error?.code !== "ENOENT") {
      console.warn(`[warn] Sub2API 号池监控配置无法读取：${String(error?.message || error).slice(0, 180)}`);
    }
    sub2ApiMonitorConfig = null;
  }
}

async function persistSub2ApiMonitorConfiguration() {
  if (!sub2ApiMonitorConfig) {
    await fsPromises.rm(SUB2API_MONITOR_PATH, { force: true });
    return;
  }
  const payload = {
    version: 1,
    enabled: Boolean(sub2ApiMonitorConfig.enabled),
    config: {
      baseUrl: sub2ApiMonitorConfig.baseUrl,
      adminApiKey: sub2ApiMonitorConfig.adminApiKey,
      groupIds: sub2ApiMonitorConfig.groupIds,
      proxyId: sub2ApiMonitorConfig.proxyId,
      concurrency: sub2ApiMonitorConfig.concurrency,
      loadFactor: sub2ApiMonitorConfig.loadFactor,
      priority: sub2ApiMonitorConfig.priority,
      modelWhitelist: sub2ApiMonitorConfig.modelWhitelist,
      rateLimitModels: sub2ApiMonitorConfig.rateLimitModels,
      rateLimitEnabled: sub2ApiMonitorConfig.rateLimitEnabled,
      planMonitorWindows: sub2ApiMonitorConfig.planMonitorWindows,
      planMonitorWindowSchedules: sub2ApiMonitorConfig.planMonitorWindowSchedules,
      codexFingerprintMode: sub2ApiMonitorConfig.codexFingerprintMode,
      intervalMinutes: sub2ApiMonitorConfig.intervalMinutes,
    },
    state: {
      lastCheckAt: sub2ApiMonitorState.lastCheckAt,
      lastError: sub2ApiMonitorState.lastError,
      lastResult: sub2ApiMonitorState.lastResult,
    },
    updatedAt: new Date().toISOString(),
  };
  const tempPath = `${SUB2API_MONITOR_PATH}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fsPromises.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await fsPromises.rename(tempPath, SUB2API_MONITOR_PATH);
}

function effectiveSub2ApiMonitorIntervalMs() {
  // 优先使用前台自定义的巡检间隔（分钟），未配置时回退到环境变量或默认 5 分钟
  if (Number.isSafeInteger(sub2ApiMonitorConfig?.intervalMinutes) && sub2ApiMonitorConfig.intervalMinutes >= MIN_SUB2API_MONITOR_INTERVAL_MINUTES) {
    return sub2ApiMonitorConfig.intervalMinutes * 60_000;
  }
  return Number.isFinite(SUB2API_MONITOR_INTERVAL_MS) && SUB2API_MONITOR_INTERVAL_MS >= 1_000
    ? SUB2API_MONITOR_INTERVAL_MS
    : DEFAULT_SUB2API_MONITOR_INTERVAL_MINUTES * 60_000;
}

function publicSub2ApiMonitorState() {
  return {
    configured: Boolean(sub2ApiMonitorConfig?.baseUrl && sub2ApiMonitorConfig?.adminApiKey),
    enabled: Boolean(sub2ApiMonitorConfig?.enabled),
    baseUrl: sub2ApiMonitorConfig?.baseUrl || null,
    adminApiKeyConfigured: Boolean(sub2ApiMonitorConfig?.adminApiKey),
    groupIds: sub2ApiMonitorConfig?.groupIds || [],
    proxyId: sub2ApiMonitorConfig?.proxyId || null,
    concurrency: sub2ApiMonitorConfig?.concurrency ?? null,
    loadFactor: sub2ApiMonitorConfig?.loadFactor ?? null,
    priority: sub2ApiMonitorConfig?.priority ?? null,
    modelWhitelist: sub2ApiMonitorConfig?.modelWhitelist || [],
    rateLimitModels: sub2ApiMonitorConfig?.rateLimitModels || [],
    rateLimitEnabled: Boolean(sub2ApiMonitorConfig?.rateLimitEnabled),
    planMonitorWindows: sub2ApiMonitorConfig?.planMonitorWindows || {},
    planMonitorWindowSchedules: sub2ApiMonitorConfig?.planMonitorWindowSchedules || [],
    codexFingerprintMode: sub2ApiMonitorConfig?.codexFingerprintMode || "session",
    intervalMinutes: sub2ApiMonitorConfig?.intervalMinutes ?? Math.max(1, Math.round(effectiveSub2ApiMonitorIntervalMs() / 60_000)),
    cooldownMinutes: Math.max(1, Math.round(SUB2API_AUTO_REPAIR_COOLDOWN_MS / 60_000)),
    running: sub2ApiMonitorState.running,
    lastCheckAt: sub2ApiMonitorState.lastCheckAt,
    nextCheckAt: sub2ApiMonitorState.nextCheckAt,
    lastError: sub2ApiMonitorState.lastError,
    lastResult: sub2ApiMonitorState.lastResult,
  };
}

function scheduleSub2ApiMonitor() {
  if (sub2ApiMonitorTimer) {
    clearInterval(sub2ApiMonitorTimer);
    sub2ApiMonitorTimer = null;
  }
  sub2ApiMonitorState.nextCheckAt = null;
  if (!sub2ApiMonitorConfig?.enabled || shuttingDown) return;
  const interval = effectiveSub2ApiMonitorIntervalMs();
  sub2ApiMonitorState.nextCheckAt = new Date(Date.now() + interval).toISOString();
  sub2ApiMonitorTimer = setInterval(() => {
    sub2ApiMonitorState.nextCheckAt = new Date(Date.now() + interval).toISOString();
    void runSub2ApiMonitor("scheduled").catch((error) => {
      console.warn(`[warn] Sub2API 号池巡检失败：${String(error?.message || error).slice(0, 180)}`);
    });
  }, interval);
  sub2ApiMonitorTimer.unref?.();
}

async function runSub2ApiMonitor(trigger = "scheduled", options = {}) {
  if (!sub2ApiMonitorConfig?.enabled) throw httpError(409, "Sub2API 号池监控未启用");
  if (sub2ApiMonitorPromise) {
    console.log(`[monitor] run=${sub2ApiMonitorRun} trigger=${trigger} stage=join`);
    return sub2ApiMonitorPromise;
  }
  const includeIneligible = trigger === "manual" && options?.includeIneligible === true;
  const config = { ...sub2ApiMonitorConfig, groupIds: [...sub2ApiMonitorConfig.groupIds] };
  // 一轮内统一使用开始时的北京时间和账号年龄，避免跨时段或远端分页导致窗口不一致。
  const monitorNow = Date.now();
  const planMonitorWindows = resolveSub2ApiPlanMonitorWindows(config.planMonitorWindows, config.planMonitorWindowSchedules, monitorNow);
  sub2ApiMonitorPromise = (async () => {
    sub2ApiMonitorState.running = true;
    sub2ApiMonitorState.lastError = null;
    // 每轮只记录阶段、计数和耗时，不输出邮箱、凭据、请求地址或远端响应。
    const run = ++sub2ApiMonitorRun;
    const startedAt = performance.now();
    const log = (stage, fields) => console.log(`[monitor] run=${run} trigger=${trigger} stage=${stage} ${fields}`);
    let phase = "sync";
    let phaseStart = startedAt;
    const advance = (next, fields) => {
      const now = performance.now();
      log(phase, `ms=${Math.round(now - phaseStart)} ${fields} next=${next}`);
      phase = next;
      phaseStart = now;
    };
    log("start", `at=${new Date(monitorNow).toISOString()} groups=${config.groupIds.length} includeIneligible=${includeIneligible ? 1 : 0} next=sync`);
    const summary = {
      trigger,
      includeIneligible,
      checked: 0,
      matched: 0,
      started: 0,
      updated: 0,
      missingTask: 0,
      ineligible: 0,
      blocked: 0,
      busy: 0,
      cooldown: 0,
      outsideGroups: 0,
      outsideWindow: 0,
      missingEmail: 0,
    };
    try {
      await syncCompletedOutputs(true);
      advance("retry", `jobs=${jobs.size} unique=${latestJobByEmail.size}`);
      const pending = await retryPendingSub2ApiUploads(config, summary);
      advance("list", `candidates=${pending} updated=${summary.updated}`);
      if (shuttingDown) throw httpError(503, "服务正在关闭，已停止号池巡检");
      const remoteAccounts = await listSub2ApiMonitorAccounts(config, planMonitorWindows, monitorNow, log);
      summary.checked = remoteAccounts.length;
      advance("filter", `checked=${summary.checked}`);
      const grouped = new Map();
      for (const account of remoteAccounts) {
        if (!isSub2ApiAccountInMonitoredGroups(account, config.groupIds)) {
          summary.outsideGroups += 1;
          continue;
        }
        if (!isSub2ApiAccountInMonitorWindow(account, planMonitorWindows, monitorNow)) {
          summary.outsideWindow += 1;
          continue;
        }
        const email = sub2ApiAccountEmail(account);
        if (!email) {
          summary.missingEmail += 1;
          continue;
        }
        if (!grouped.has(email)) grouped.set(email, []);
        grouped.get(email).push(account);
      }

      advance("match", `emails=${grouped.size} outsideGroups=${summary.outsideGroups} outsideWindow=${summary.outsideWindow}`);
      // 累计各个邮箱的串行等待，避免为每个账号单独写日志。
      let lockMs = 0, lookupMs = 0, credentialsMs = 0, enqueueMs = 0, metadataMs = 0;
      for (const [email, accounts] of grouped) {
        const lockStart = performance.now();
        await withEmailJobLock(email, async () => {
          const lookupStart = performance.now();
          lockMs += lookupStart - lockStart;
          const job = findJobByEmail(email);
          lookupMs += performance.now() - lookupStart;
          if (!job) {
            summary.missingTask += accounts.length;
            return;
          }
          summary.matched += accounts.length;
          if (job.autoRepairBlocked) {
            summary.blocked += accounts.length;
            return;
          }
          if (isActive(job.status) || job.autoRepairOperation) {
            summary.busy += accounts.length;
            return;
          }
          if (isAutoRepairCoolingDown(job) && trigger !== "manual") {
            summary.cooldown += accounts.length;
            return;
          }
          const credentialsStart = performance.now();
          await reloadMissingJobCredentials(job);
          credentialsMs += performance.now() - credentialsStart;
          const eligibility = getAutoRepairEligibility(job);
          if (!includeIneligible && !eligibility.eligible) {
            summary.ineligible += accounts.length;
            return;
          }

          const operation = createSub2ApiAutoRepairOperation(config, accounts);
          const enqueueStart = performance.now();
          await forceReloginJob(job, {}, { autoRepair: operation });
          enqueueMs += performance.now() - enqueueStart;
          appendJobLog(
            job,
            includeIneligible
              ? `[monitor] 全量手动巡检发现 ${accounts.length} 条需要重新登录的账号记录，已加入重新登录并授权队列。\n`
              : `[monitor] Sub2API 号池发现 ${accounts.length} 条需要重新登录的账号记录，已自动加入重新登录并授权队列。\n`,
          );
          const metadataStart = performance.now();
          await saveJobMetadata(job);
          metadataMs += performance.now() - metadataStart;
          summary.started += accounts.length;
        });
      }

      advance("persist", `matched=${summary.matched} started=${summary.started} missing=${summary.missingTask}`
        + ` lockMs=${Math.round(lockMs)} lookupMs=${Math.round(lookupMs)} credentialsMs=${Math.round(credentialsMs)}`
        + ` enqueueMs=${Math.round(enqueueMs)} metadataMs=${Math.round(metadataMs)}`);
      sub2ApiMonitorState.lastCheckAt = new Date().toISOString();
      sub2ApiMonitorState.lastResult = summary;
      await persistSub2ApiMonitorConfiguration();
      log("done", `persistMs=${Math.round(performance.now() - phaseStart)} totalMs=${Math.round(performance.now() - startedAt)}`);
      return summary;
    } catch (error) {
      log("failed", `phase=${phase} status=${error?.remoteStatus || error?.status || 0} ms=${Math.round(performance.now() - phaseStart)} totalMs=${Math.round(performance.now() - startedAt)}`);
      sub2ApiMonitorState.lastCheckAt = new Date().toISOString();
      sub2ApiMonitorState.lastError = String(error?.message || error).slice(0, 500);
      await persistSub2ApiMonitorConfiguration().catch(() => {});
      throw error;
    } finally {
      sub2ApiMonitorState.running = false;
    }
  })().finally(() => {
    sub2ApiMonitorPromise = null;
  });
  return sub2ApiMonitorPromise;
}

function createSub2ApiAutoRepairOperation(config, accounts) {
  const validAccounts = accounts.filter((account) => {
    const id = Number(account?.id);
    return Number.isSafeInteger(id) && id > 0;
  });
  return {
    accountIds: validAccounts.map((account) => Number(account.id)),
    accounts: validAccounts,
    backend: monitorBackendIdentity(config),
    config,
    startedAt: new Date().toISOString(),
  };
}

async function retryPendingSub2ApiUploads(config, summary) {
  const backend = monitorBackendIdentity(config);
  // 仅为待重传的最新任务加锁，拿到锁后再复核当前任务和待重传状态。
  const candidates = listUniqueJobs((job) => job.autoRepairPendingAccountIds?.length);
  for (const candidate of candidates) {
    await withEmailJobLock(candidate.email, async () => {
      const job = findJobByEmail(candidate.email);
      const pendingIds = [...new Set(job?.autoRepairPendingAccountIds || [])]
        .map(Number)
        .filter((id) => Number.isSafeInteger(id) && id > 0);
      if (
        !job
        || pendingIds.length === 0
        || job.autoRepairPendingBackend !== backend
        || !job.resultSaved
        || job.status !== "completed"
        || job.autoRepairOperation
        || isAutoRepairCoolingDown(job)
      ) return;

      const singleRelogin = job.autoRepairPendingMode === "single_relogin";
      const accounts = singleRelogin ? pendingIds.map((id) => ({ id })) : [];
      const missingIds = [];
      try {
        for (const accountId of singleRelogin ? [] : pendingIds) {
          const account = await getSub2ApiAccount(config, accountId);
          if (account) accounts.push(account);
          else missingIds.push(accountId);
        }
      } catch (error) {
        job.autoRepairLastAttemptAt = new Date().toISOString();
        job.autoRepairLastError = String(error?.message || error).slice(0, 500);
        appendJobLog(job, `[monitor] 读取待重传的 Sub2API 账号失败：${job.autoRepairLastError}。\n`);
        touch(job);
        await saveJobMetadata(job);
        return;
      }

      if (missingIds.length) {
        const missing = new Set(missingIds);
        job.autoRepairPendingAccountIds = pendingIds.filter((id) => !missing.has(id));
        appendJobLog(job, `[monitor] ${missingIds.length} 条待重传账号已从 Sub2API 删除，已停止重试。\n`);
      }
      if (!accounts.length) {
        job.autoRepairPendingBackend = null;
        job.autoRepairLastError = null;
        touch(job);
        await saveJobMetadata(job);
        return;
      }

      job.autoRepairOperation = createSub2ApiAutoRepairOperation(config, accounts);
      if (singleRelogin) {
        job.autoRepairOperation.source = "single_relogin";
        job.autoRepairOperation.reloginOperationId = job.sub2apiRelogin?.id;
        job.autoRepairOperation.restoreState = job.sub2apiRelogin?.restoreState !== false;
      }
      job.autoRepairLastAttemptAt = new Date().toISOString();
      appendJobLog(job, `[monitor] 正在重传 ${accounts.length} 条上次未完成的 Sub2API 更新，不重复登录。\n`);
      if (await finishSub2ApiAutoRepairSuccess(job)) summary.updated += accounts.length;
    });
  }
  return candidates.length;
}

async function getSub2ApiAccount(config, accountId) {
  try {
    const payload = await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}`);
    const account = payload?.data && typeof payload.data === "object" ? payload.data : payload;
    if (!account || Number(account.id) !== Number(accountId)) {
      throw new Error(`Sub2API 账号 ${accountId} 返回数据不完整`);
    }
    return account;
  } catch (error) {
    if (error?.remoteStatus === 404) return null;
    throw error;
  }
}

async function listSub2ApiAccounts(config, { status = "", log } = {}) {
  // 勾选了号池时按每个分组分别查询（接口只支持单个 group 参数），未勾选时读取全部 openai 账号
  const groupIds = config.groupIds.length ? config.groupIds : [null];
  const accounts = [];
  const seen = new Set();
  for (const groupId of groupIds) {
    const pageSize = 100;
    let page = 1;
    let pages = 1;
    do {
      const query = new URLSearchParams({
        page: String(page),
        page_size: String(pageSize),
        platform: "openai",
      });
      if (status) query.set("status", status);
      if (groupId !== null) query.set("group", String(groupId));
      const pageInfo = `status=${status} group=${groupId ?? "all"} page=${page}`;
      log?.("page-start", pageInfo);
      const requestStart = performance.now();
      const payload = await requestSub2Api(config, `/api/v1/admin/accounts?${query}`);
      const requestMs = Math.round(performance.now() - requestStart);
      const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
      const items = Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [];
      for (const account of items) {
        if (!account || String(account.platform || "openai") !== "openai") continue;
        const accountId = Number(account.id);
        if (Number.isSafeInteger(accountId)) {
          if (seen.has(accountId)) continue;
          seen.add(accountId);
        }
        accounts.push(account);
      }
      const reportedPages = Number(data?.pages);
      pages = Number.isSafeInteger(reportedPages) && reportedPages > 0
        ? reportedPages
        : items.length >= pageSize ? page + 1 : page;
      log?.("page", `${pageInfo} pages=${pages} items=${items.length} ms=${requestMs}`);
      page += 1;
    } while (page <= pages && page <= 1_000);
  }
  return accounts;
}

async function listSub2ApiErrorAccounts(config, log) {
  const accounts = await listSub2ApiAccounts(config, { status: "error", log });
  return accounts.filter((account) => String(account.status || "error") === "error");
}

async function listSub2ApiMonitorAccounts(config, planMonitorWindows, now = Date.now(), log) {
  // 开启限流检测并填写模型时，串行拉取 error 与 model_rate_limited 账号并合并去重；否则只拉取 error 账号
  if (!config.rateLimitEnabled || !config.rateLimitModels.length) {
    return listSub2ApiErrorAccounts(config, log);
  }
  // 1. 先查 error，再查 model_rate_limited，避免并发打高 Sub2API 压力；任一查询失败直接抛出中止本轮巡检
  const errorAccounts = await listSub2ApiAccounts(config, { status: "error", log });
  const rateLimitedAccounts = await listSub2ApiAccounts(config, { status: "model_rate_limited", log });
  // 2. 合并两次查询结果并按账号 ID 去重
  const accounts = [];
  const seen = new Set();
  for (const account of [...errorAccounts, ...rateLimitedAccounts]) {
    const accountId = Number(account?.id);
    if (Number.isSafeInteger(accountId)) {
      if (seen.has(accountId)) continue;
      seen.add(accountId);
    }
    accounts.push(account);
  }
  // 3. 沿用原有状态及新账号限流判定逻辑
  return accounts.filter((account) => (
    String(account.status || "").toLowerCase() === "error"
    || isRecentModelRateLimitedAccount(account, config, planMonitorWindows, now)
  ));
}

function isRecentModelRateLimitedAccount(account, config, planMonitorWindows, now = Date.now()) {
  // 仅处理状态正常的新账号：指定模型出现在 model_rate_limits 中，且账号年龄在巡检窗口内
  if (!config.rateLimitEnabled || String(account?.status || "").toLowerCase() !== "active") return false;
  const modelRateLimits = account?.extra?.model_rate_limits;
  if (!modelRateLimits || typeof modelRateLimits !== "object" || Array.isArray(modelRateLimits)) return false;
  if (!config.rateLimitModels.some((model) => Object.prototype.hasOwnProperty.call(modelRateLimits, model))) return false;
  return isSub2ApiAccountInMonitorWindow(account, planMonitorWindows, now);
}

function sub2ApiReloginError(status, code, message) {
  return Object.assign(httpError(status, message), { reloginCode: code });
}

function publicReloginError(job, message) {
  let text = String(message || "");
  for (const secret of [job?.password, job?.totpSecret, job?.mailApiUrl, job?.mailRequestBody, mailRequestConfig.url, consoleApiKey, sub2ApiMonitorConfig?.adminApiKey]) {
    if (secret) text = text.split(String(secret)).join("[redacted]");
  }
  return text.replace(/((?:["']?(?:access_token|refresh_token|id_token|authorization)["']?)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi, "$1[redacted]").slice(0, 1000);
}

function publicSub2ApiReloginOperation(job) {
  const operation = job.sub2apiRelogin;
  if (!operation) return null;
  let { phase, error, completedAt, updateStatus } = operation;
  // 登录异常退出可能先清除修复上下文；状态查询仍须准确结束这一轮操作。
  if (phase === "authorizing" && isTerminalStatus(job.status) && !job.autoRepairOperation) {
    phase = job.status === "canceled" ? "canceled" : "failed";
    error = job.lastError || "登录流程已中断，请重新发起授权";
    completedAt ||= job.updatedAt;
    updateStatus = "not_started";
  }
  return {
    id: operation.id,
    sub2apiAccountId: operation.sub2apiAccountId,
    restoreState: operation.restoreState !== false,
    phase,
    updateStatus,
    error: error ? publicReloginError(job, error) : null,
    startedAt: operation.startedAt,
    completedAt: completedAt || null,
  };
}

function sub2ApiReloginBusy(job) {
  return !canForceRelogin(job) || Boolean(job.autoRepairOperation);
}

function publicSub2ApiReloginStatus(email, job) {
  if (!job) return { accountExists: false, email, jobId: null, operation: null };
  const requiresInput = INPUT_WAIT_STATUSES.has(job.status) && !isAwaitingAutomaticInput(job);
  return {
    accountExists: true,
    email: job.email,
    jobId: job.id,
    status: job.status,
    prompt: publicReloginError(job, job.status === "queued" ? `排队中，前方还有 ${Math.max(0, getQueuePosition(job) - 1)} 条任务` : job.prompt),
    queuePosition: job.status === "queued" ? getQueuePosition(job) : 0,
    requiresInput,
    inputType: requiresInput ? job.status : null,
    lastError: job.lastError ? publicReloginError(job, job.lastError) : null,
    attempt: job.attempt,
    manualInputAutoRetryCount: job.manualInputAutoRetryCount || 0,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt || null,
    operation: publicSub2ApiReloginOperation(job),
  };
}

async function handleSub2ApiReloginRequest(req, res, requestUrl) {
  let email = "";
  let job = null;
  const starting = req.method === "POST";
  try {
    const body = starting ? await readJson(req) : null;
    const rawEmail = starting ? body?.email : requestUrl.searchParams.get("email");
    email = typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : "";
    if (!isEmail(email)) throw sub2ApiReloginError(400, "INVALID_EMAIL", "请提供有效的 email");
    job = findJobByEmail(email);
    const providedId = starting && Object.hasOwn(body, "sub2apiAccountId");
    if (providedId && (!Number.isSafeInteger(body.sub2apiAccountId) || body.sub2apiAccountId <= 0)) {
      throw sub2ApiReloginError(400, "INVALID_SUB2API_ACCOUNT_ID", "sub2apiAccountId 必须为正安全整数");
    }
    if (starting && Object.hasOwn(body, "restoreState") && typeof body.restoreState !== "boolean") {
      throw sub2ApiReloginError(400, "INVALID_RESTORE_STATE", "restoreState 必须为布尔值");
    }
    if (!job) throw sub2ApiReloginError(404, "ACCOUNT_NOT_FOUND", "本系统未找到该邮箱的账号资料");
    if (!starting) {
      sendJson(res, 200, publicSub2ApiReloginStatus(email, job));
      return;
    }
    if (sub2ApiReloginBusy(job)) throw sub2ApiReloginError(409, "ACCOUNT_BUSY", "该账号已有排队、登录或远端更新任务");
    await withEmailJobLock(email, async () => {
      job = findJobByEmail(email);
      if (!job || job.deleted) throw sub2ApiReloginError(404, "ACCOUNT_NOT_FOUND", "本系统未找到该邮箱的账号资料");
      if (sub2ApiReloginBusy(job)) throw sub2ApiReloginError(409, "ACCOUNT_BUSY", "该账号已有排队、登录或远端更新任务");
      if (!sub2ApiMonitorConfig?.baseUrl || !sub2ApiMonitorConfig?.adminApiKey) {
        throw sub2ApiReloginError(409, "SUB2API_NOT_CONFIGURED", "请先配置 Sub2API 后端地址与管理员 API Key");
      }
      if (shuttingDown) throw sub2ApiReloginError(409, "SERVICE_SHUTTING_DOWN", "服务正在关闭，请稍后重试");
      const config = { ...sub2ApiMonitorConfig };
      const accountId = providedId ? body.sub2apiAccountId : (await findSub2ApiAccountByEmail(config, email))?.id;
      if (!Number.isSafeInteger(accountId) || accountId <= 0) {
        throw sub2ApiReloginError(404, "SUB2API_ACCOUNT_NOT_FOUND", "Sub2API 中未找到名称包含该邮箱的 OpenAI OAuth 账号");
      }
      // 显式 ID 不在启动时查询；仅更新信息模式在回写前读取远端快照进行合并。
      const operation = createSub2ApiAutoRepairOperation(config, [{ id: accountId }]);
      operation.source = "single_relogin";
      operation.restoreState = body.restoreState !== false;
      job.sub2apiRelogin = {
        id: crypto.randomUUID(),
        sub2apiAccountId: accountId,
        restoreState: operation.restoreState,
        phase: "authorizing",
        updateStatus: "pending",
        error: null,
        startedAt: new Date().toISOString(),
        completedAt: null,
      };
      operation.reloginOperationId = job.sub2apiRelogin.id;
      job.autoRepairPendingMode = "single_relogin";
      clearAutoRepairBlock(job);
      await forceReloginJob(job, {}, { autoRepair: operation });
      appendJobLog(job, `[sub2api] 已启动单账号重新登录，授权后仅更新远端账号 ${accountId}。\n`);
      await saveJobMetadata(job);
      sendJson(res, 202, { ...publicSub2ApiReloginStatus(email, job), started: true });
    });
  } catch (error) {
    const status = error?.status || 500;
    const code = error?.reloginCode || (status === 504 ? "SUB2API_REQUEST_TIMEOUT" : status === 502 ? "SUB2API_REQUEST_FAILED" : status === 400 || status === 413 ? "INVALID_REQUEST" : "RELOGIN_START_FAILED");
    const message = error?.remoteStatus ? `Sub2API 返回 HTTP ${error.remoteStatus}` : error?.message || "请求失败";
    sendJson(res, status, {
      ...publicSub2ApiReloginStatus(email, job?.deleted ? null : job),
      ...(starting ? { started: false } : {}),
      code,
      error: publicReloginError(job, message),
    });
  }
}

async function findSub2ApiAccountByEmail(config, email) {
  const query = new URLSearchParams({
    search: email,
    platform: "openai",
    type: "oauth",
    page: "1",
    page_size: "1",
    sort_by: "created_at",
    sort_order: "desc",
  });
  const payload = await requestSub2Api(config, `/api/v1/admin/accounts?${query}`);
  const data = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  const account = (Array.isArray(data?.items) ? data.items : Array.isArray(data) ? data : [])[0];
  if (!account) return null;
  const id = Number(account.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw httpError(502, "Sub2API 查询返回了无效账号 ID");
  return { id };
}

function sub2ApiAccountEmail(account) {
  const direct = [account?.credentials?.email, account?.extra?.email]
    .map((value) => String(value || "").trim().toLowerCase())
    .find(isEmail);
  if (direct) return direct;
  const match = String(account?.name || "").toLowerCase().match(/[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/i);
  return match && isEmail(match[0]) ? match[0] : null;
}

async function mapSub2ApiAccountsByEmail(config) {
  // 读取勾选号池（未勾选时读取全部）的 openai 账号，建立 邮箱 -> 远端账号列表 的索引
  const byEmail = new Map();
  for (const account of await listSub2ApiAccounts(config)) {
    const email = sub2ApiAccountEmail(account);
    if (!email) continue;
    if (!byEmail.has(email)) byEmail.set(email, []);
    byEmail.get(email).push(account);
  }
  return byEmail;
}

function isSub2ApiAccountInMonitoredGroups(account, groupIds) {
  if (!groupIds.length) return true;
  const accountGroupIds = [
    ...(Array.isArray(account?.group_ids) ? account.group_ids : []),
    ...(Array.isArray(account?.account_groups) ? account.account_groups.map((item) => item?.group_id) : []),
  ].map(Number).filter(Number.isSafeInteger);
  return groupIds.some((id) => accountGroupIds.includes(Number(id)));
}

function decodeJwtPayloadSafe(jwt) {
  if (!jwt || typeof jwt !== "string") return null;
  const [, payload] = jwt.split(".");
  if (!payload) return null;
  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractAccountSubscriptionMetadata(account) {
  const credentials = account?.credentials && typeof account.credentials === "object" ? account.credentials : {};
  const directPlanType = String(credentials.plan_type || "").trim();
  const rawDirectExpiry = String(credentials.subscription_expires_at || "").trim();
  const directExpiresAt = rawDirectExpiry && Number.isFinite(Date.parse(rawDirectExpiry)) ? rawDirectExpiry : "";

  const idClaims = decodeJwtPayloadSafe(credentials.id_token);
  const accessClaims = decodeJwtPayloadSafe(credentials.access_token);
  const idAuth = idClaims?.["https://api.openai.com/auth"];
  const accessAuth = accessClaims?.["https://api.openai.com/auth"];

  const jwtPlanType = String(idAuth?.chatgpt_plan_type || accessAuth?.chatgpt_plan_type || "").trim();
  const rawJwtExpiry = String(idAuth?.chatgpt_subscription_active_until || accessAuth?.chatgpt_subscription_active_until || "").trim();
  const jwtExpiresAt = rawJwtExpiry && Number.isFinite(Date.parse(rawJwtExpiry)) ? rawJwtExpiry : "";
  const hasJwtAuthClaims = Boolean(
    (idAuth && typeof idAuth === "object" && idAuth.chatgpt_plan_type)
    || (accessAuth && typeof accessAuth === "object" && accessAuth.chatgpt_plan_type),
  );

  return {
    planType: directPlanType || jwtPlanType,
    subscriptionExpiresAt: directExpiresAt || jwtExpiresAt,
    hasJwtAuthClaims,
    jwtHasSubscriptionExpiry: Boolean(jwtExpiresAt),
  };
}

function enrichSub2ApiAccountSubscription(account) {
  if (!account || typeof account !== "object") return account;
  const { planType, subscriptionExpiresAt } = extractAccountSubscriptionMetadata(account);
  const baseCredentials = account.credentials && typeof account.credentials === "object" ? account.credentials : null;
  if (!baseCredentials) return account;
  if (!planType && !subscriptionExpiresAt) return account;
  const credentials = { ...baseCredentials };
  if (planType && !String(credentials.plan_type || "").trim()) credentials.plan_type = planType;
  if (subscriptionExpiresAt && !String(credentials.subscription_expires_at || "").trim()) {
    credentials.subscription_expires_at = subscriptionExpiresAt;
  }
  return { ...account, credentials };
}

async function syncJobSubscriptionMetadataFromOutput(job) {
  try {
    const raw = await fsPromises.readFile(job.outputPath, "utf8");
    const parsed = JSON.parse(raw);
    const account = Array.isArray(parsed?.accounts) ? parsed.accounts[0] : null;
    if (!account) return;
    const { planType, subscriptionExpiresAt, hasJwtAuthClaims } = extractAccountSubscriptionMetadata(account);
    if (planType) job.planType = planType;
    if (subscriptionExpiresAt) {
      job.subscriptionExpiresAt = subscriptionExpiresAt;
    } else if (hasJwtAuthClaims) {
      job.subscriptionExpiresAt = null;
    }
  } catch {}
}

function sub2ApiAccountMonitorWindowHours(account, planMonitorWindows) {
  // 按 credentials.plan_type 选择小时数（缺失时尝试从 JWT 解析），未匹配时使用 default；null 表示不限制账号创建时间
  if (!planMonitorWindows || typeof planMonitorWindows !== "object") return null;
  const planType = (
    String(account?.credentials?.plan_type || "").trim()
    || extractAccountSubscriptionMetadata(account).planType
  ).toLowerCase();
  const hours = planType && Object.prototype.hasOwnProperty.call(planMonitorWindows, planType)
    ? planMonitorWindows[planType]
    : planMonitorWindows.default;
  return Number.isFinite(hours) && hours > 0 ? hours : null;
}

function isSub2ApiAccountInMonitorWindow(account, planMonitorWindows, now = Date.now()) {
  // 未配置窗口时保持原有巡检行为；配置后只纳入创建时间在窗口内的账号
  const hours = sub2ApiAccountMonitorWindowHours(account, planMonitorWindows);
  if (hours === null) return true;
  const createdAt = Date.parse(String(account?.created_at || ""));
  if (!Number.isFinite(createdAt)) return false;
  const ageMs = now - createdAt;
  return ageMs >= 0 && ageMs <= hours * 3_600_000;
}

function monitorBackendIdentity(config) {
  return crypto.createHash("sha256").update(String(config?.baseUrl || "")).digest("hex").slice(0, 24);
}

function isAutoRepairCoolingDown(job) {
  if (!job.autoRepairLastAttemptAt || !Number.isFinite(SUB2API_AUTO_REPAIR_COOLDOWN_MS) || SUB2API_AUTO_REPAIR_COOLDOWN_MS <= 0) return false;
  return Date.now() - new Date(job.autoRepairLastAttemptAt).getTime() < SUB2API_AUTO_REPAIR_COOLDOWN_MS;
}

function getAutoRepairEligibility(job) {
  if (job.autoRepairBlocked) return { eligible: false, reason: "账号已确认封禁、删除或永久停用" };
  if (job.awaitingFirstLogin) {
    if (!job.password && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动登录的密码或邮件收码 API" };
    return { eligible: true, reason: "已登记凭据，尚未验证自动登录；远端异常时将尝试首次自动登录" };
  }
  if (!job.lastAuthAutomated) return { eligible: false, reason: job.lastAuthAutomationReason || "上次授权不是全自动完成" };
  const requirements = job.lastAuthRequirements || {};
  if (requirements.password && !job.password) return { eligible: false, reason: "已保存的密码无法读取" };
  if (requirements.emailOtp && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动收取邮箱验证码的 API" };
  if (requirements.mfa && !job.totpSecret) return { eligible: false, reason: "已保存的 2FA 密钥无法读取" };
  if (!job.password && !job.mailApiUrl) return { eligible: false, reason: "缺少可自动登录的密码或邮件收码 API" };
  if (job.hasTotpCredential && !job.totpSecret) return { eligible: false, reason: "2FA 密钥在当前系统上无法恢复" };
  return { eligible: true, reason: "上次完整登录全自动完成，所需资料仍可用" };
}

function finishSub2ApiAutoRepairSuccess(job) {
  const operationPromise = performSub2ApiAutoRepairSuccess(job);
  sub2ApiAutoRepairPromises.add(operationPromise);
  void operationPromise.then(
    () => sub2ApiAutoRepairPromises.delete(operationPromise),
    () => sub2ApiAutoRepairPromises.delete(operationPromise),
  );
  return operationPromise;
}

async function updateSub2ApiAccountCredentials(config, remoteAccount, localAccount, restoreState = true) {
  const accountId = Number(remoteAccount?.id);
  if (!Number.isSafeInteger(accountId) || accountId <= 0) return false;
  const enrichedLocal = enrichSub2ApiAccountSubscription(localAccount);
  const subscriptionMeta = extractAccountSubscriptionMetadata(enrichedLocal);
  // 与号池巡检保持一致：远端已有配置为基础，仅覆盖本地新凭据和 Codex 指纹模式
  const credentials = {
    ...(remoteAccount.credentials && typeof remoteAccount.credentials === "object" ? remoteAccount.credentials : {}),
    ...(enrichedLocal?.credentials && typeof enrichedLocal.credentials === "object" ? enrichedLocal.credentials : {}),
  };
  if (subscriptionMeta.planType) credentials.plan_type = subscriptionMeta.planType;
  if (subscriptionMeta.subscriptionExpiresAt) {
    credentials.subscription_expires_at = subscriptionMeta.subscriptionExpiresAt;
  } else if (subscriptionMeta.hasJwtAuthClaims && !subscriptionMeta.jwtHasSubscriptionExpiry) {
    delete credentials.subscription_expires_at;
  }
  const extra = {
    ...(remoteAccount.extra && typeof remoteAccount.extra === "object" ? remoteAccount.extra : {}),
    codex_fingerprint_mode: config.codexFingerprintMode,
  };
  await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}`, {
    method: "PUT",
    body: JSON.stringify({ credentials, extra }),
  });
  if (!restoreState) return true;
  await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}/clear-error`, {
    method: "POST",
    body: "{}",
  });
  await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}/schedulable`, {
    method: "POST",
    body: JSON.stringify({ schedulable: true }),
  });
  return true;
}

async function applySub2ApiOAuthCredentials(config, accountId, localAccount, restoreState = true) {
  const enrichedLocal = enrichSub2ApiAccountSubscription(localAccount);
  // 导出文件把 user ID 放在 extra；OAuth 管理接口使用 credentials 中的同一身份字段。
  const credentials = { ...enrichedLocal.credentials };
  const userId = String(credentials.chatgpt_user_id || enrichedLocal.extra?.chatgpt_user_id || "").trim();
  if (userId) credentials.chatgpt_user_id = userId;
  if (!restoreState) {
    const remoteAccount = await getSub2ApiAccount(config, accountId);
    if (!remoteAccount) throw new Error(`Sub2API 账号 ${accountId} 已不存在`);
    if (remoteAccount.platform !== "openai" || remoteAccount.type !== "oauth") {
      throw new Error("仅更新信息模式要求目标是 OpenAI OAuth 账号");
    }
    const remoteUserId = String(remoteAccount.credentials?.chatgpt_user_id || remoteAccount.extra?.chatgpt_user_id || "").trim();
    const remoteEmail = sub2ApiAccountEmail(remoteAccount);
    const localEmail = sub2ApiAccountEmail(enrichedLocal);
    if ((remoteUserId && userId && remoteUserId !== userId)
      || (remoteEmail && localEmail && remoteEmail !== localEmail)
      || (!(remoteUserId && userId) && !(remoteEmail && localEmail))) {
      throw new Error("新授权身份与目标 Sub2API 账号不匹配，未更新账号信息");
    }
    // 不调用专用 OAuth 应用、清错或调度接口，避免它们恢复账号状态。
    credentials._token_version = Date.now();
    return updateSub2ApiAccountCredentials(config, remoteAccount, { ...enrichedLocal, credentials }, false);
  }
  const payload = await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}/apply-oauth-credentials`, {
    method: "POST",
    body: JSON.stringify({
      type: "oauth",
      credentials,
      extra: { codex_fingerprint_mode: config.codexFingerprintMode },
    }),
  });
  // 专用接口的 extra 更新失败只记日志；核对回包，避免误报指纹已同步。
  const updated = payload?.data && typeof payload.data === "object" ? payload.data : payload;
  if (updated?.extra?.codex_fingerprint_mode !== config.codexFingerprintMode) {
    throw new Error("Sub2API 未确认 Codex 指纹模式已更新");
  }
  await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}/clear-error`, { method: "POST", body: "{}" });
  await requestSub2Api(config, `/api/v1/admin/accounts/${accountId}/schedulable`, {
    method: "POST",
    body: JSON.stringify({ schedulable: true }),
  });
  return true;
}

function setSingleReloginUpdateState(job, operation, phase, updateStatus, error = null) {
  if (operation.source !== "single_relogin" || job.sub2apiRelogin?.id !== operation.reloginOperationId) return;
  Object.assign(job.sub2apiRelogin, {
    phase,
    updateStatus,
    error,
    completedAt: ["completed", "failed", "canceled"].includes(phase) ? new Date().toISOString() : null,
  });
}

async function performSub2ApiAutoRepairSuccess(job) {
  const operation = job.autoRepairOperation;
  if (!operation) return false;
  job.autoRepairPendingAccountIds = [...new Set(operation.accountIds)];
  job.autoRepairPendingBackend = operation.backend;
  job.autoRepairPendingMode = operation.source === "single_relogin" ? "single_relogin" : null;
  setSingleReloginUpdateState(job, operation, "updating", "updating");
  try {
    await saveJobMetadata(job);
    const payload = await buildSub2ApiUploadPayload([job]);
    const localAccount = payload.accounts.find((account) => sub2ApiAccountEmail(account) === job.email.toLowerCase())
      || payload.accounts[0];
    if (!localAccount?.credentials) throw new Error("新授权文件中没有可更新的账号凭据");

    const pendingIds = new Set(job.autoRepairPendingAccountIds);
    for (const remoteAccount of operation.accounts) {
      const accountId = Number(remoteAccount.id);
      const updated = operation.source === "single_relogin"
        ? await applySub2ApiOAuthCredentials(operation.config, accountId, localAccount, operation.restoreState !== false)
        : await updateSub2ApiAccountCredentials(operation.config, remoteAccount, localAccount);
      if (!updated) continue;
      pendingIds.delete(accountId);
      job.autoRepairPendingAccountIds = [...pendingIds];
    }

    job.autoRepairLastSuccessAt = new Date().toISOString();
    job.autoRepairLastError = null;
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = null;
    job.autoRepairPendingMode = null;
    job.autoRepairOperation = null;
    setSingleReloginUpdateState(job, operation, "completed", "succeeded");
    clearAutoRepairBlock(job);
    appendJobLog(job, `[monitor] 已用新授权覆盖更新 Sub2API 中的 ${operation.accountIds.length} 条账号记录。\n`);
    touch(job);
    await saveJobMetadata(job);
    return true;
  } catch (error) {
    job.autoRepairLastAttemptAt = new Date().toISOString();
    job.autoRepairLastError = operation.source === "single_relogin"
      ? publicReloginError(job, error?.remoteStatus ? `Sub2API 返回 HTTP ${error.remoteStatus}` : error?.message || error)
      : String(error?.message || error).slice(0, 500);
    job.autoRepairOperation = null;
    setSingleReloginUpdateState(job, operation, "failed", "failed", job.autoRepairLastError);
    appendJobLog(job, `[monitor] 新授权已生成，但更新 Sub2API 失败：${job.autoRepairLastError}。下次巡检会优先重传，不会重复登录。\n`);
    touch(job);
    await saveJobMetadata(job);
    return false;
  }
}

async function finishSub2ApiAutoRepairFailure(job) {
  if (!job.autoRepairOperation) return;
  const operation = job.autoRepairOperation;
  job.autoRepairOperation = null;
  job.autoRepairLastAttemptAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason || job.lastError || "自动重新登录并授权未完成";
  setSingleReloginUpdateState(job, operation, job.status === "canceled" ? "canceled" : "failed", "not_started", job.autoRepairLastError);
  job.autoRepairPendingMode = null;
  appendJobLog(job, job.autoRepairBlocked
    ? "[monitor] 自动授权确认账号已永久不可用，已停止后续巡检。\n"
    : `[monitor] 本次自动授权未完成，${Math.max(1, Math.round(SUB2API_AUTO_REPAIR_COOLDOWN_MS / 60_000))} 分钟内不会重复启动。\n`);
  if (!job.autoRepairBlocked) {
    job.autoRepairPendingAccountIds = [];
    job.autoRepairPendingBackend = operation.backend;
  }
  touch(job);
  await saveJobMetadata(job);
}

async function exportSourceAccounts(res, ids) {
  const selected = resolveSelectedJobs(ids);
  const lines = [];
  for (const job of selected) {
    let password = job.password || "";
    let totpSecret = job.totpSecret || "";
    if ((!password && job.hasPasswordCredential) || (!totpSecret && job.hasTotpCredential)) {
      const storedCredentials = await loadStoredLoginCredentials(job.email);
      password ||= storedCredentials.password;
      totpSecret ||= storedCredentials.totpSecret;
    }
    if ((job.loginMode === "password" || job.hasPasswordCredential) && !password) {
      throw httpError(409, `${job.email} 的密码未能从系统安全凭据存储读取，请重新导入该账号资料`);
    }
    if (job.hasTotpCredential && !totpSecret) {
      throw httpError(409, `${job.email} 的 2FA 密钥未能从系统安全凭据存储读取，请重新导入该账号资料`);
    }
    if (password) {
      const parts = [job.email, password];
      if (job.mailRequestBody) parts.push(job.mailRequestBody);
      else if (job.mailApiUrl) parts.push(job.mailApiUrl);
      if (totpSecret) parts.push(totpSecret);
      lines.push(parts.join("----"));
      continue;
    }
    if (job.mailRequestBody) {
      lines.push(totpSecret
        ? `${job.email}----${job.mailRequestBody}----${totpSecret}`
        : `${job.email}----${job.mailRequestBody}`);
      continue;
    }
    if (job.mailApiUrl) {
      lines.push(totpSecret
        ? `${job.email}----${job.mailApiUrl}----${totpSecret}`
        : `${job.email}----${job.mailApiUrl}`);
      continue;
    }
    if (job.loginMode === "manual") {
      throw httpError(409, `${job.email} 是旧版本任务，原始登录资料未保存，请重新导入该账号资料后再导出`);
    }
    lines.push(totpSecret ? `${job.email}--------${totpSecret}` : job.email);
  }
  const payload = Buffer.from(`\uFEFF${lines.join("\n")}\n`, "utf8");
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "content-disposition": `attachment; filename="chatgpt-account-source-${lines.length}-accounts-${downloadTimestamp()}.txt"`,
    "content-length": payload.length,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function publicJob(job) {
  const autoRepair = getAutoRepairEligibility(job);
  return {
    id: job.id,
    email: job.email,
    status: job.status,
    prompt: job.status === "queued"
      ? `排队中，前方还有 ${Math.max(0, getQueuePosition(job) - 1)} 条任务`
      : job.prompt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    lastOperationAt: job.lastOperationAt || job.createdAt,
    lastOperationType: job.lastOperationType || "initial_authorization",
    completedAt: job.completedAt,
    planType: job.planType || null,
    subscriptionExpiresAt: job.subscriptionExpiresAt || null,
    lastError: job.lastError,
    canDownload: Boolean(job.resultSaved),
    loginMode: job.loginMode || (job.mailApiUrl ? "email_otp" : "manual"),
    hasTotpKey: Boolean(job.totpSecret || job.hasTotpCredential),
    autoEmailOtp: Boolean(job.mailApiUrl),
    mailStatus: job.mailStatus,
    mailApiError: job.mailApiError,
    currentPhone: job.currentPhone,
    phoneError: job.phoneError,
    totpSetupSecret: job.status === "totp_setup_otp" ? job.totpSetupSecret : null,
    totpSetupUri: job.status === "totp_setup_otp" ? job.totpSetupUri : null,
    totpSetupError: job.totpSetupError || null,
    passwordAddError: job.passwordAddError || null,
    passwordAddedAt: job.passwordAddedAt || null,
    smsProviderId: job.smsProviderId,
    smsProviderName: job.smsProviderName,
    smsServiceLabel: job.smsServiceLabel,
    smsStatus: job.smsStatus,
    smsError: job.smsError,
    securityCheckRequired: Boolean(job.securityCheckRequired),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    canResume: job.status === "resume_available",
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job),
    canSetupTotp: canSetupTotp(job),
    canAddPassword: canAddPassword(job),
    restartRequired: job.restartRequired,
    proxyConfigured: Boolean(job.proxyUrl),
    autoRepairEligible: autoRepair.eligible,
    autoRepairEligibilityReason: autoRepair.reason,
    autoRepairBlocked: Boolean(job.autoRepairBlocked),
    autoRepairBlockedReason: job.autoRepairBlockedReason || null,
    autoRepairLastAttemptAt: job.autoRepairLastAttemptAt || null,
    autoRepairLastSuccessAt: job.autoRepairLastSuccessAt || null,
    autoRepairLastError: job.autoRepairLastError || null,
    sub2apiRelogin: publicSub2ApiReloginOperation(job),
    canReloginAndUpdateSub2Api: Boolean(sub2ApiMonitorConfig?.baseUrl && sub2ApiMonitorConfig?.adminApiKey) && !sub2ApiReloginBusy(job),
    manualInputAutoRetryCount: job.manualInputAutoRetryCount || 0,
    attempt: job.attempt,
    queuePosition: job.status === "queued" ? getQueuePosition(job) : 0,
  };
}

function publicSelectionJob(job) {
  return {
    id: job.id,
    email: job.email,
    status: job.status,
    canDownload: Boolean(job.resultSaved),
    canRetry: ["failed", "canceled", "reauth_required", "resume_available"].includes(job.status),
    canRegenerate: job.status === "completed" && job.resultSaved,
    canForceRelogin: canForceRelogin(job),
    canSetupTotp: canSetupTotp(job),
    canAddPassword: canAddPassword(job),
  };
}

function canForceRelogin(job) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available", "registered"].includes(job.status);
}

function canSetupTotp(job) {
  if (job.totpSecret || job.hasTotpCredential || job.totpKnownEnabled) return false;
  if (job.status === "completed" && job.resultSaved) return true;
  return Boolean(job.loginCheckpointAvailable)
    && ["phone", "phone_otp", "resume_available", "failed", "canceled", "reauth_required"].includes(job.status);
}

function canAddPassword(job) {
  if (job.password || job.hasPasswordCredential) return false;
  if (job.status === "completed" && job.resultSaved) return true;
  return Boolean(job.loginCheckpointAvailable)
    && ["phone", "phone_otp", "resume_available", "failed", "canceled", "reauth_required"].includes(job.status);
}

function setStage(job, status, prompt) {
  if (isTerminalStatus(job.status)) return;
  const previousStatus = job.status;
  job.status = status;
  job.prompt = prompt;
  job.lastError = null;
  touch(job);
  if (status !== previousStatus) armInputWaitTimeout(job);
}

function armInputWaitTimeout(job) {
  // 状态切换时清掉旧计时，进入等待输入状态才重新开始计时
  clearTimeout(job.inputWaitTimer);
  job.inputWaitTimer = null;
  if (!INPUT_WAIT_STATUSES.has(job.status)) return;

  // 完整登录首次真正需要人工输入时，先安全地完整重登一次；自动收码期间不占用人工等待计时。
  if (job.runMode === "full") {
    if (isAwaitingAutomaticInput(job)) return;
    if (!Number(job.manualInputAutoRetryCount || 0)) {
      const { status, runId } = job;
      job.inputWaitTimer = setTimeout(() => {
        void withEmailJobLock(job.email, async () => {
          if (job.status !== status || job.runId !== runId || !job.child) return;
          if (isAwaitingAutomaticInput(job)) return;
          job.manualInputAutoRetryCount = 1;
          appendJobLog(job, `[input] 首次需要手动输入 ${status}，正在自动重新登录一次。\n`);
          try {
            const restarted = await forceReloginJob(job, {}, {
              autoRepair: job.autoRepairOperation,
              preserveManualInputAutoRetry: true,
              inputRetryRunId: runId,
            });
            // 等待凭据期间若流程自行前进，不取消已经恢复的登录，也不消耗重试额度。
            if (!restarted) {
              job.manualInputAutoRetryCount = 0;
              armInputWaitTimeout(job);
              await saveJobMetadata(job);
            }
          } catch (error) {
            await failManualInputAutoRetry(job, error);
          }
        }).catch(() => {});
      }, 0);
      job.inputWaitTimer.unref?.();
      return;
    }
  }

  scheduleInputWaitTimeout(job);
}

function isAwaitingAutomaticInput(job) {
  return (job.status === "email_otp" && Boolean(job.mailPollRunning || job.mailPollToken))
    || (job.status === "phone" && job.smsStatus === "requesting")
    || (job.status === "phone_otp" && Boolean(job.smsPollToken));
}

function canRestartForManualInput(job, inputRetry) {
  return inputRetry
    && job.runMode === "full"
    && INPUT_WAIT_STATUSES.has(job.status)
    && Boolean(job.child)
    && !isAwaitingAutomaticInput(job);
}

async function failManualInputAutoRetry(job, error) {
  // Invalidate the old child before recording failure so its close handler cannot clear the repair context twice.
  job.runId = crypto.randomUUID();
  job.queueRunId = null;
  job.child?.kill("SIGTERM");
  job.child = null;
  failJob(job, `首次自动重新登录失败：${String(error?.message || error)}`);
  await finishSub2ApiAutoRepairFailure(job);
  await saveJobMetadata(job);
  scheduleQueuedJobs();
}

function scheduleInputWaitTimeout(job) {
  const { status, runId } = job;
  job.inputWaitTimer = setTimeout(() => {
    void withEmailJobLock(job.email, async () => {
      if (job.status !== status || job.runId !== runId || !job.child) return;
      const minutes = Math.round(INPUT_WAIT_TIMEOUT_MS / 60_000 * 10) / 10;
      job.lastError = `等待输入超过 ${minutes} 分钟，已自动取消任务以释放并发`;
      if (job.runMode === "full") {
        // 手动输入超时后标记为不可自动修复，避免后台巡检重复触发无人值守的人工输入流程
        job.lastAuthAutomated = false;
        job.lastAuthAutomationReason = `等待手动输入 ${status} 超时（${minutes} 分钟），需人工处理`;
        job.awaitingFirstLogin = false;
        job.authAutomationAttempt = null;
      }
      appendJobLog(
        job,
        `[timeout] 等待 ${status} 输入超过 ${minutes} 分钟，自动取消任务${job.runMode === "full" ? "并标记为不可自动修复" : ""}。\n`,
      );
      await cancelJob(job);
    }).catch(() => {});
  }, INPUT_WAIT_TIMEOUT_MS);
  job.inputWaitTimer.unref?.();
}

function failJob(job, message) {
  if (isTerminalStatus(job.status)) return;
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.status = "failed";
  clearJobProxyRotation(job);
  job.prompt = "流程失败";
  job.lastError = message;
  if (isPermanentAccountFailure(message)) markAutoRepairBlocked(job, message);
  if (!job.child && job.autoRepairOperation) void finishSub2ApiAutoRepairFailure(job).catch(() => {});
  touch(job);
  void saveJobMetadata(job).catch(() => {});
}

function clearJobProxyRotation(job) {
  if (job.fallbackProxyUrl) {
    // 失败候选的 Cookie 不可在原绑定代理上恢复；保留标记直至新流程生成检查点。
    job.discardLoginCheckpoint = true;
    job.loginCheckpointAvailable = false;
  }
  job.fallbackProxyUrl = null;
  job.attemptedProxyUrls = null;
}

function beginAuthorizationAutomationAttempt(job, source) {
  clearJobProxyRotation(job);
  job.attemptedProxyUrls = new Set([job.proxyUrl || ""]);
  job.authAutomationAttempt = {
    source,
    startedAt: new Date().toISOString(),
    requirements: { password: false, emailOtp: false, mfa: false },
    automatic: { password: false, emailOtp: false, mfa: false },
    manual: { password: false, emailOtp: false, mfa: false },
  };
}

function markAuthorizationRequirement(job, field) {
  if (!job.authAutomationAttempt?.requirements || !Object.hasOwn(job.authAutomationAttempt.requirements, field)) return;
  job.authAutomationAttempt.requirements[field] = true;
}

function markAuthorizationAutomatic(job, field) {
  if (!job.authAutomationAttempt?.automatic || !Object.hasOwn(job.authAutomationAttempt.automatic, field)) return;
  job.authAutomationAttempt.automatic[field] = true;
}

function markAuthorizationManual(job, field) {
  if (!job.authAutomationAttempt?.manual || !Object.hasOwn(job.authAutomationAttempt.manual, field)) return;
  job.authAutomationAttempt.manual[field] = true;
}

function completeAuthorizationAutomationAttempt(job) {
  const attempt = job.authAutomationAttempt;
  if (!attempt) return;
  const reasons = [];
  for (const [field, label] of [["password", "密码"], ["emailOtp", "邮箱验证码"], ["mfa", "登录 2FA 验证码"]]) {
    if (attempt.manual[field]) reasons.push(`${label}由用户手动输入`);
    else if (attempt.requirements[field] && !attempt.automatic[field]) reasons.push(`${label}未记录为自动完成`);
  }
  const hasAutomaticLoginSource = attempt.requirements.password
    || attempt.requirements.emailOtp
    || Boolean(job.password || job.mailApiUrl);
  if (!hasAutomaticLoginSource) reasons.push("没有可用于下次自动登录的密码或邮件收码接口");

  job.lastAuthAutomated = reasons.length === 0;
  job.lastAuthAutomationReason = reasons.length ? reasons.join("；") : "上次完整登录未需要人工输入密码、邮箱码或登录 2FA";
  job.lastAuthAutomatedAt = new Date().toISOString();
  job.lastAuthRequirements = { ...attempt.requirements };
  job.awaitingFirstLogin = false;
  job.authAutomationAttempt = null;
  appendJobLog(job, job.lastAuthAutomated
    ? "[automation] 本次完整登录已记录为可自动修复。\n"
    : `[automation] 本次完整登录不可自动修复：${job.lastAuthAutomationReason}。\n`);
}

function clearAutoRepairBlock(job) {
  job.autoRepairBlocked = false;
  job.autoRepairBlockedReason = null;
  job.autoRepairBlockedAt = null;
}

function markAutoRepairBlocked(job, reason) {
  job.autoRepairBlocked = true;
  job.autoRepairBlockedReason = String(reason || "账号已被永久停用").slice(0, 500);
  job.autoRepairBlockedAt = new Date().toISOString();
  job.autoRepairLastError = job.autoRepairBlockedReason;
  job.autoRepairPendingAccountIds = [];
  job.autoRepairPendingBackend = null;
  job.autoRepairOperation = null;
  appendJobLog(job, "[monitor] 已确认账号被封禁、删除或永久停用，后续号池巡检将直接跳过。\n");
}

function isPermanentAccountFailure(message) {
  const text = String(message || "");
  return /(?:account|user)_(?:deactivated|deleted|suspended|disabled)|(?:your|this) account (?:has been|is) (?:deleted|deactivated|suspended|disabled)|account has been (?:deleted|deactivated|suspended|disabled)|deleted or deactivated|do not have an account because it has been deleted/i.test(text);
}

function requireStage(job, expected) {
  if (job.status !== expected) {
    throw httpError(409, `The flow is currently at ${job.status}, not ${expected}`);
  }
}

function touch(job) {
  job.updatedAt = new Date().toISOString();
}

function recordJobOperation(job, type, at = new Date().toISOString()) {
  job.lastOperationAt = at;
  job.lastOperationType = type;
}

function sanitizeLog(text) {
  return String(text)
    .replace(/([?&](?:code|token|state|csrf|nonce|otp|login_hint|code_challenge)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/(access_token|refresh_token|id_token|password|totp_secret|2fa_key)\s*[=:]\s*[^\s,}]+/gi, "$1=<redacted>");
}

function isActive(status) {
  return !isTerminalStatus(status);
}

function occupiesActiveSlot(job) {
  return isActive(job.status) && job.status !== "queued";
}

function getQueuePosition(job) {
  if (job.status !== "queued") return 0;
  return [...jobs.values()]
    .filter((item) => item.status === "queued")
    .sort((a, b) => String(a.queuedAt || a.createdAt).localeCompare(String(b.queuedAt || b.createdAt)))
    .findIndex((item) => item.id === job.id) + 1;
}

function isTerminalStatus(status) {
  return ["completed", "failed", "canceled", "reauth_required", "resume_available", "registered"].includes(status);
}

function uniqueByJson(items) {
  const seen = new Set();
  return items.filter((item) => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function registerJob(job) {
  jobs.set(job.id, job);
  const key = job.email.toLowerCase();
  const latest = latestJobByEmail.get(key);
  // 恢复任务的顺序不固定，创建时间相同时沿用原稳定排序中先加入的任务。
  if (!latest || sortNewestFirst(job, latest) < 0) latestJobByEmail.set(key, job);
}

function listUniqueJobs(filter) {
  return [...jobs.values()]
    .filter((job) => (!filter || filter(job)) && findJobByEmail(job.email) === job)
    .sort(sortNewestFirst);
}

function findJobByEmail(email) {
  const key = String(email || "").toLowerCase();
  return latestJobByEmail.get(key) || null;
}

async function withEmailJobLock(email, operation) {
  const key = String(email || "").trim().toLowerCase();
  const previous = emailJobLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  emailJobLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (emailJobLocks.get(key) === current) emailJobLocks.delete(key);
  }
}

function resolveSelectedJobs(ids) {
  if (!Array.isArray(ids) || ids.length === 0) throw httpError(400, "请至少选择一条任务");
  const uniqueIds = [...new Set(ids.map((id) => String(id)))];
  if (uniqueIds.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多操作 ${MAX_BATCH_JOBS} 条任务`);
  const selected = uniqueIds.map((id) => jobs.get(id));
  if (selected.some((job) => !job)) throw httpError(404, "部分任务不存在，请刷新页面后重试");
  return selected;
}

async function deleteJobsByEmail(email) {
  const matching = [...jobs.values()].filter((job) => job.email.toLowerCase() === email);
  const directories = new Set();
  matching.forEach((job) => {
    job.deleted = true;
    deletedJobIds.add(job.id);
    stopMailPolling(job);
    releaseSmsNumber(job, "idle");
    job.runId = crypto.randomUUID();
    job.child?.kill("SIGTERM");
    job.child = null;
    directories.add(path.dirname(job.outputPath));
    jobs.delete(job.id);
  });
  latestJobByEmail.delete(email);
  await Promise.allSettled(matching.map((job) => job.metadataWritePromise).filter(Boolean));
  await Promise.all([
    ...[...directories].map((directory) => fsPromises.rm(directory, { recursive: true, force: true })),
    deleteStoredLoginCredentials(email),
  ]);
  scheduleQueuedJobs();
}

function downloadTimestamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function setRestoredJob(id, job) {
  // 重新导入前再次确认墓碑，避免与删除操作交错时把任务复活
  if (deletedJobIds.has(id)) return;
  const operation = job.sub2apiRelogin;
  if (operation?.phase === "authorizing" && job.status === "queued") {
    if (job.autoRepairPendingMode === "single_relogin" && sub2ApiMonitorConfig
      && job.autoRepairPendingBackend === monitorBackendIdentity(sub2ApiMonitorConfig)) {
      job.autoRepairOperation = createSub2ApiAutoRepairOperation(sub2ApiMonitorConfig, [{ id: operation.sub2apiAccountId }]);
      job.autoRepairOperation.source = "single_relogin";
      job.autoRepairOperation.reloginOperationId = operation.id;
      job.autoRepairOperation.restoreState = operation.restoreState !== false;
    } else {
      job.status = "failed";
      job.lastError = "服务重启后 Sub2API 后端配置不可用或已变更，请重新发起授权";
    }
  }
  if (operation?.phase === "updating" || (operation?.phase === "authorizing" && isTerminalStatus(job.status))) {
    operation.phase = job.status === "canceled" ? "canceled" : "failed";
    operation.updateStatus = operation.updateStatus === "updating" ? "failed" : "not_started";
    operation.error = job.lastError || "服务重启时操作尚未完成，远端更新可由后续巡检重传";
    operation.completedAt = new Date().toISOString();
  }
  registerJob(job);
}

async function syncCompletedOutputs(force = false) {
  if (!force && Date.now() - lastOutputSyncAt < 2_000) return;
  if (outputSyncPromise) return outputSyncPromise;
  outputSyncPromise = (async () => {
    lastOutputSyncAt = Date.now();
    let entries = [];
    try {
      entries = await fsPromises.readdir(OUTPUT_ROOT, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
      if (jobs.has(entry.name) || deletedJobIds.has(entry.name)) return;
      const outputDir = path.join(OUTPUT_ROOT, entry.name);
      const outputPath = path.join(outputDir, "sub2api-import-oauth.json");
      const checkpointPath = path.join(outputDir, LOGIN_CHECKPOINT_FILENAME);
      const totpResultPath = path.join(outputDir, TOTP_SETUP_RESULT_FILENAME);
      const passwordAddResultPath = path.join(outputDir, PASSWORD_ADD_RESULT_FILENAME);
      let metadata = {};
      try {
        metadata = JSON.parse(await fsPromises.readFile(path.join(outputDir, JOB_META_FILENAME), "utf8"));
      } catch {}

      try {
        const [raw, stat] = await Promise.all([fsPromises.readFile(outputPath, "utf8"), fsPromises.stat(outputPath)]);
        const data = JSON.parse(raw);
        if (data.type !== "sub2api-data" || !Array.isArray(data.accounts) || !data.accounts.length) throw new Error("invalid output");
        const account = data.accounts[0];
        const subscriptionMeta = extractAccountSubscriptionMetadata(account);
        const email = metadata.email || account?.credentials?.email || account?.extra?.email || account?.name || `restored-${entry.name}`;
        const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
        let storedCredentials = await loadStoredLoginCredentials(email);
        const completedAt = stat.mtime.toISOString();
        const updatedAt = metadata.updated_at || completedAt;
        const passwordRecovery = await recoverAddedPasswordCredential({
          email,
          resultPath: passwordAddResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = passwordRecovery.credentials;
        const totpRecovery = await recoverActivatedTotpCredential({
          email,
          resultPath: totpResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = totpRecovery.credentials;
        const restoredOperation = restoredOutputOperationState(metadata, completedAt, totpRecovery, passwordRecovery);
        setRestoredJob(entry.name, {
          id: entry.name,
          email,
          status: restoredOperation.status,
          prompt: restoredOperation.prompt,
          createdAt: metadata.created_at || completedAt,
          updatedAt,
          lastOperationAt: metadata.last_operation_at || metadata.created_at || completedAt,
          lastOperationType: metadata.last_operation_type || "initial_authorization",
          completedAt: metadata.completed_at || completedAt,
          planType: subscriptionMeta.planType || metadata.plan_type || null,
          subscriptionExpiresAt: subscriptionMeta.subscriptionExpiresAt || metadata.subscription_expires_at || null,
          outputPath,
          checkpointPath,
          totpResultPath,
          passwordAddResultPath,
          logs: restoredOperation.log,
          lastError: restoredOperation.lastError,
          child: null,
          parserTail: "",
          resultSaved: true,
          loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (mailApiUrl ? "email_otp" : metadata.login_mode || "manual"),
          password: storedCredentials.password,
          totpSecret: storedCredentials.totpSecret,
          ...restoredCredentialFlags(metadata, storedCredentials),
          mailApiUrl,
          mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
          proxyUrl: storedCredentials.proxyUrl,
          mailSeenCandidateKeys: new Set(),
          mailCandidateCounts: new Map(),
          mailStatus: mailApiUrl ? "ready" : "manual",
          mailApiError: null,
          mailPollRunning: false,
          mailPollToken: null,
          mailPollResendCount: 0,
          mailPollCycleStartedAt: null,
          currentPhone: metadata.sms_number || metadata.luban_number || null,
          phoneError: null,
          restartRequired: false,
          attempt: Math.max(1, Number(metadata.attempt || 1)),
          runId: null,
          runMode: null,
          fallbackInProgress: false,
          ...restoredTotpSetupState(metadata, storedCredentials),
          ...restoredProxyRiskState(metadata),
          ...restoredAutoRepairState(metadata),
          totpSetupError: restoredOperation.totpSetupError,
          passwordAddError: restoredOperation.passwordAddError,
          passwordAddedAt: metadata.password_added_at || passwordRecovery.addedAt || null,
          pendingNewPassword: null,
          totpSetupResumesAuthorization: false,
          passwordAddResumesAuthorization: false,
          loginCheckpointAvailable: false,
          securityCheckRequired: Boolean(metadata.security_check_required),
          ...newSmsState(),
        });
        return;
      } catch {}

      try {
        const [raw, stat] = await Promise.all([fsPromises.readFile(checkpointPath, "utf8"), fsPromises.stat(checkpointPath)]);
        const checkpoint = JSON.parse(raw);
        if (checkpoint?.version !== 1 || typeof checkpoint.email !== "string" || !checkpoint.email) return;
        const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
        const email = metadata.email || checkpoint.email;
        let storedCredentials = await loadStoredLoginCredentials(email);
        const passwordRecovery = await recoverAddedPasswordCredential({
          email,
          resultPath: passwordAddResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = passwordRecovery.credentials;
        const totpRecovery = await recoverActivatedTotpCredential({
          email,
          resultPath: totpResultPath,
          credentials: storedCredentials,
        });
        storedCredentials = totpRecovery.credentials;
        const restoredAt = stat.mtime.toISOString();
        const savedStatus = String(metadata.status || "");
        const restoredStatus = passwordRecovery.recovered || totpRecovery.recovered
          ? "resume_available"
          : isTerminalStatus(savedStatus) ? savedStatus : "resume_available";
        setRestoredJob(entry.name, {
          id: entry.name,
          email,
          status: restoredStatus,
          prompt: totpRecovery.recovered
            ? "已恢复成功激活的 2FA 密钥，可以继续未完成的 Codex 授权"
            : passwordRecovery.recovered
              ? "已恢复成功添加的新密码，可以继续未完成的 Codex 授权"
            : metadata.prompt || (restoredStatus === "resume_available"
              ? "检测到邮箱登录检查点，可以继续手机号绑定"
              : "已恢复上次操作状态，登录检查点仍然保留"),
          createdAt: metadata.created_at || restoredAt,
          updatedAt: metadata.updated_at || restoredAt,
          lastOperationAt: metadata.last_operation_at || metadata.created_at || restoredAt,
          lastOperationType: metadata.last_operation_type || "initial_authorization",
          completedAt: null,
          planType: metadata.plan_type || null,
          subscriptionExpiresAt: metadata.subscription_expires_at || null,
          outputPath,
          checkpointPath,
          totpResultPath,
          passwordAddResultPath,
          logs: totpRecovery.recovered
            ? "[restore] 已从中断的 2FA 设置流程恢复并安全保存密钥。\n"
            : passwordRecovery.recovered
              ? "[restore] 已从中断的添加密码流程恢复并安全保存新密码。\n"
            : `[restore] 已恢复 ${checkpoint.stage || "unknown"} 阶段的登录检查点。\n`,
          lastError: passwordRecovery.recovered || totpRecovery.recovered
            ? "ChatGPT 登录状态已保留，点击继续流程即可重新开始 Codex 授权"
            : metadata.last_error || (restoredStatus === "resume_available"
              ? "上次流程在生成授权文件前中断"
              : null),
          child: null,
          parserTail: "",
          resultSaved: false,
          loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (mailApiUrl ? "email_otp" : metadata.login_mode || "manual"),
          password: storedCredentials.password,
          totpSecret: storedCredentials.totpSecret,
          ...restoredCredentialFlags(metadata, storedCredentials),
          mailApiUrl,
          mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
          proxyUrl: storedCredentials.proxyUrl,
          mailSeenCandidateKeys: new Set(),
          mailCandidateCounts: new Map(),
          mailStatus: mailApiUrl ? "ready" : "manual",
          mailApiError: null,
          mailPollRunning: false,
          mailPollToken: null,
          mailPollResendCount: 0,
          mailPollCycleStartedAt: null,
          currentPhone: checkpoint.oauth?.phone || metadata.sms_number || metadata.luban_number || null,
          phoneError: null,
          restartRequired: false,
          attempt: Math.max(1, Number(metadata.attempt || 1)),
          runId: null,
          runMode: null,
          fallbackInProgress: false,
          ...restoredTotpSetupState(metadata, storedCredentials),
          ...restoredProxyRiskState(metadata),
          ...restoredAutoRepairState(metadata),
          totpSetupError: totpRecovery.error || null,
          passwordAddError: passwordRecovery.error || metadata.password_add_error || null,
          passwordAddedAt: metadata.password_added_at || passwordRecovery.addedAt || null,
          pendingNewPassword: null,
          totpSetupResumesAuthorization: false,
          passwordAddResumesAuthorization: false,
          loginCheckpointAvailable: !metadata.discard_login_checkpoint,
          securityCheckRequired: Boolean(metadata.security_check_required),
          ...restoredSmsState(metadata),
        });
      } catch {
        if (
          !metadata.email
          || !isEmail(metadata.email)
        ) return;
        const storedCredentials = await loadStoredLoginCredentials(metadata.email);
        const mailApiUrl = validateMailApiUrl(metadata.mail_api_url) ? metadata.mail_api_url : null;
        const restoredAt = metadata.updated_at || new Date().toISOString();
        const missingStoredCredentials = restoredMissingCredentials(metadata, storedCredentials);
        const storedCredentialsMissing = missingStoredCredentials.length > 0;
        const savedStatus = String(metadata.status || "");
        const restartable = ["queued", "starting"].includes(savedStatus);
        const interrupted = Boolean(savedStatus) && !isTerminalStatus(savedStatus) && !restartable;
        const restoredStatus = storedCredentialsMissing && restartable
          ? "reauth_required"
          : restartable
            ? "queued"
            : interrupted || !savedStatus
              ? "failed"
              : savedStatus;
        const restoredPrompt = storedCredentialsMissing && restartable
          ? "登录资料需要重新确认"
          : restartable
            ? "服务重启后已恢复，等待任务槽位"
            : interrupted || !savedStatus
              ? "上次流程因服务重启中断，可以重新授权"
              : metadata.prompt || "已恢复上次任务状态";
        const restoredError = storedCredentialsMissing && restartable
          ? `请重新导入或填写${missingStoredCredentials.join("、")}后重试，任务不会使用缺失的资料自动登录`
          : interrupted || !savedStatus
            ? metadata.last_error || `上次 ${savedStatus || "未知"} 阶段未完成`
            : metadata.last_error || null;
        setRestoredJob(entry.name, {
          id: entry.name,
          email: metadata.email,
          status: restoredStatus,
          prompt: restoredPrompt,
          createdAt: metadata.created_at || restoredAt,
          updatedAt: restoredAt,
          lastOperationAt: metadata.last_operation_at || metadata.created_at || restoredAt,
          lastOperationType: metadata.last_operation_type || "initial_authorization",
          completedAt: metadata.completed_at || null,
          planType: metadata.plan_type || null,
          subscriptionExpiresAt: metadata.subscription_expires_at || null,
          outputPath,
          checkpointPath,
          totpResultPath,
          passwordAddResultPath,
          logs: storedCredentialsMissing && restartable
            ? `[restore] 系统安全凭据存储中无法恢复${missingStoredCredentials.join("、")}，已停止自动启动。\n`
            : restartable
              ? "[restore] 已恢复排队任务，等待可用任务槽位。\n"
              : interrupted || !savedStatus
                ? "[restore] 上次任务在生成授权文件前中断，已恢复为可重试状态。\n"
                : "[restore] 已恢复上次任务状态。\n",
          lastError: restoredError,
          child: null,
          parserTail: "",
          resultSaved: false,
          loginMode: metadata.login_mode === "password" || storedCredentials.password ? "password" : (mailApiUrl ? "email_otp" : metadata.login_mode || "manual"),
          password: storedCredentials.password,
          totpSecret: storedCredentials.totpSecret,
          ...restoredCredentialFlags(metadata, storedCredentials),
          mailApiUrl,
          mailRequestBody: typeof metadata.mail_request_body === "string" ? metadata.mail_request_body : "",
          proxyUrl: storedCredentials.proxyUrl,
          mailSeenCandidateKeys: new Set(),
          mailCandidateCounts: new Map(),
          mailStatus: mailApiUrl ? "baseline" : "manual",
          mailApiError: null,
          mailPollRunning: false,
          mailPollToken: null,
          mailPollResendCount: 0,
          mailPollCycleStartedAt: null,
          currentPhone: metadata.sms_number || null,
          phoneError: null,
          restartRequired: restoredStatus === "reauth_required",
          attempt: Math.max(1, Number(metadata.attempt || 1)),
          runId: null,
          runMode: null,
          queuedMode: restoredStatus === "queued" && metadata.queued_mode === "refresh" ? "refresh" : "full",
          queuedAt: restoredStatus === "queued" ? metadata.queued_at || restoredAt : null,
          queuedStartPrompt: metadata.queued_mode === "refresh"
            ? "正在使用已有刷新令牌直接生成新授权"
            : "正在建立登录会话",
          fallbackInProgress: false,
          ...restoredTotpSetupState(metadata, storedCredentials),
          ...restoredProxyRiskState(metadata),
          ...restoredAutoRepairState(metadata),
          passwordAddError: metadata.password_add_error || null,
          passwordAddedAt: metadata.password_added_at || null,
          pendingNewPassword: null,
          totpSetupResumesAuthorization: false,
          passwordAddResumesAuthorization: false,
          loginCheckpointAvailable: Boolean(metadata.login_checkpoint_available) && !metadata.discard_login_checkpoint,
          securityCheckRequired: Boolean(metadata.security_check_required),
          ...newSmsState(),
        });
      }
    }));
  })().finally(() => {
    outputSyncPromise = null;
  });
  return outputSyncPromise;
}

async function recoverActivatedTotpCredential({ email, resultPath, credentials }) {
  let result;
  try {
    result = JSON.parse(await fsPromises.readFile(resultPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { credentials, recovered: false, error: null };
    return { credentials, recovered: false, error: `2FA 结果文件无法读取：${error.message}` };
  }
  if (result?.activation_succeeded !== true || !result?.secret) {
    return { credentials, recovered: false, error: null };
  }
  try {
    const secret = normalizeTotpSecret(result.secret);
    const nextCredentials = { ...credentials, totpSecret: secret };
    const persisted = await saveStoredLoginCredentials(email, nextCredentials);
    if (!persisted) {
      return {
        credentials: nextCredentials,
        recovered: false,
        error: "2FA 已激活，但当前系统不支持持久凭据存储；结果文件已保留",
      };
    }
    await removePrivateFile(resultPath);
    return { credentials: nextCredentials, recovered: true, error: null };
  } catch (error) {
    return {
      credentials,
      recovered: false,
      error: `2FA 已激活，但密钥恢复失败：${error.message}；结果文件已保留`,
    };
  }
}

async function recoverAddedPasswordCredential({ email, resultPath, credentials }) {
  let result;
  try {
    result = JSON.parse(await fsPromises.readFile(resultPath, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return { credentials, recovered: false, error: null, addedAt: null };
    return { credentials, recovered: false, error: `添加密码结果文件无法读取：${error.message}`, addedAt: null };
  }
  if (
    result?.version !== 1
    || String(result.email || "").toLowerCase() !== email.toLowerCase()
    || typeof result.password !== "string"
    || result.password.length < 12
  ) {
    return { credentials, recovered: false, error: "添加密码结果文件格式不正确", addedAt: null };
  }
  const nextCredentials = { ...credentials, password: result.password };
  try {
    const persisted = await saveStoredLoginCredentials(email, nextCredentials);
    if (!persisted) {
      return {
        credentials: nextCredentials,
        recovered: false,
        error: "密码已经添加，但当前系统不支持持久凭据存储；结果文件已保留",
        addedAt: result.added_at || null,
      };
    }
    await removePrivateFile(resultPath);
    return { credentials: nextCredentials, recovered: true, error: null, addedAt: result.added_at || null };
  } catch (error) {
    return {
      credentials,
      recovered: false,
      error: `密码已经添加，但新密码恢复失败：${error.message}；结果文件已保留`,
      addedAt: result.added_at || null,
    };
  }
}

function restoredOutputOperationState(metadata, completedAt, totpRecovery, passwordRecovery) {
  const savedStatus = String(metadata.status || "");
  const interrupted = savedStatus && !isTerminalStatus(savedStatus);
  const status = !savedStatus || savedStatus === "completed"
    ? "completed"
    : interrupted ? "failed" : savedStatus;
  if (passwordRecovery.recovered) {
    return {
      status: "completed",
      prompt: "已恢复上次成功添加的新密码，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: null,
      log: "[restore] 已从中断的添加密码流程恢复并安全保存新密码。\n",
    };
  }
  if (passwordRecovery.error) {
    return {
      status: "completed",
      prompt: "原授权文件仍可下载，新密码需要重试恢复",
      lastError: null,
      totpSetupError: null,
      passwordAddError: passwordRecovery.error,
      log: `[restore] ${passwordRecovery.error}\n`,
    };
  }
  if (savedStatus.startsWith("password_add") || metadata.queued_mode === "password_add") {
    return {
      status: "completed",
      prompt: "服务重启中断了添加密码，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: "添加密码尚未完成，请重新点击添加密码",
      log: "[restore] 添加密码被服务重启中断，旧授权文件未受影响。\n",
    };
  }
  if (totpRecovery.recovered) {
    return {
      status: "completed",
      prompt: "已恢复上次成功激活的 2FA 密钥，原授权文件仍可下载",
      lastError: null,
      totpSetupError: null,
      passwordAddError: null,
      log: "[restore] 已从中断的 2FA 设置流程恢复并安全保存密钥。\n",
    };
  }
  if (totpRecovery.error) {
    return {
      status: "completed",
      prompt: "原授权文件仍可下载，2FA 密钥需要重试恢复",
      lastError: metadata.last_error || null,
      totpSetupError: totpRecovery.error,
      passwordAddError: null,
      log: `[restore] ${totpRecovery.error}\n`,
    };
  }
  if (interrupted) {
    return {
      status,
      prompt: "上次操作因服务重启中断，旧授权文件仍可下载",
      lastError: metadata.last_error || `上次 ${savedStatus} 阶段未完成`,
      totpSetupError: savedStatus.startsWith("totp_") ? "服务重启时 2FA 设置未完成" : null,
      passwordAddError: savedStatus.startsWith("password_add") ? "服务重启时添加密码未完成，请重新发起" : null,
      log: "[restore] 检测到旧授权文件，同时保留了上次中断的操作状态。\n",
    };
  }
  return {
    status,
    prompt: metadata.prompt || (status === "completed"
      ? "已从本地输出目录恢复，可以下载导入文件"
      : "旧授权文件仍可下载，已恢复最近一次操作状态"),
    lastError: metadata.last_error || null,
    totpSetupError: savedStatus.startsWith("totp_") ? "服务重启时 2FA 设置未完成" : null,
    passwordAddError: metadata.password_add_error || null,
    log: `[restore] 已恢复任务状态，旧授权文件时间 ${completedAt}。\n`,
  };
}

function isEmail(value) {
  const text = String(value || "");
  if (!text || text.length > 254 || /\s/.test(text)) return false;
  const at = text.lastIndexOf("@");
  if (at <= 0 || at !== text.indexOf("@")) return false;
  const local = text.slice(0, at);
  const domain = text.slice(at + 1);
  if (local.length > 64 || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return false;
  if (!/^[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local)) return false;
  const labels = domain.split(".");
  if (labels.length < 2 || labels.some((label) => (
    !label
    || label.length > 63
    || label.startsWith("-")
    || label.endsWith("-")
    || !/^[A-Z0-9-]+$/i.test(label)
  ))) return false;
  const topLevelDomain = labels.at(-1);
  if (!/^(?:[A-Z]{2,63}|XN--[A-Z0-9-]{2,59})$/i.test(topLevelDomain)) return false;
  return true;
}

function normalizeProxyUrl(value) {
  const text = String(value || "").trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw httpError(400, "账号代理必须是完整的 http://、https://、socks5:// 或 socks5h:// 地址");
  }
  if (!["http:", "https:", "socks5:", "socks5h:"].includes(parsed.protocol) || !parsed.hostname) {
    throw httpError(400, "账号代理只支持 http、https、socks5 和 socks5h 协议");
  }
  return parsed.toString();
}

const PROXY_CHECK_PROFILES = ["chrome150", "chrome146", "chrome145", "chrome142", "chrome136"];

const EXIT_IP_ENDPOINTS = [
  {
    // Cloudflare 自己的 trace 端点就在 chatgpt.com 域名下，受限代理也能访问，还能带出地区/机房
    url: (chatgptBase) => `${chatgptBase}/cdn-cgi/trace`,
    parse: (text) => {
      const ip = /(?:^|\n)ip=([0-9a-fA-F:.]{3,45})/.exec(text)?.[1] || null;
      if (!ip) return null;
      return {
        ip,
        loc: /(?:^|\n)loc=([A-Z]{2})/.exec(text)?.[1] || null,
        colo: /(?:^|\n)colo=([A-Za-z0-9]{3})/.exec(text)?.[1] || null,
      };
    },
  },
  { url: () => "https://api.ipify.org", parse: (text) => (/^[0-9a-fA-F:.]{3,45}$/.test(text) ? { ip: text, loc: null, colo: null } : null) },
  { url: () => "https://ifconfig.me/ip", parse: (text) => (/^[0-9a-fA-F:.]{3,45}$/.test(text) ? { ip: text, loc: null, colo: null } : null) },
  { url: () => "https://ipinfo.io/ip", parse: (text) => (/^[0-9a-fA-F:.]{3,45}$/.test(text) ? { ip: text, loc: null, colo: null } : null) },
];

async function fetchProxyExitInfo(transport, chatgptBase) {
  let lastError = null;
  for (const endpoint of EXIT_IP_ENDPOINTS) {
    try {
      const response = await transport.request("GET", endpoint.url(chatgptBase), { timeoutMs: 15_000 });
      if (response.status !== 200) {
        lastError = `HTTP ${response.status}`;
        continue;
      }
      const parsed = endpoint.parse((await response.text()).trim());
      if (parsed) return { ...parsed, error: null };
      lastError = "返回内容无法解析";
    } catch (error) {
      lastError = String(error?.message || error).trim().slice(0, 200);
    }
  }
  return { ip: null, loc: null, colo: null, error: lastError || "获取失败" };
}

async function runProxyCheck(proxyUrl, { solver = false } = {}) {
  // 快速模式：不启用过盾，逐个指纹探测是否被 Cloudflare 挑战；开启过盾时只测默认指纹（较慢）
  const chatgptBase = String(process.env.CHATGPT_BASE || "https://chatgpt.com").replace(/\/$/, "");
  const defaultProfile = effectiveTlsProfile();
  const profiles = solver ? [defaultProfile] : PROXY_CHECK_PROFILES;
  const results = [];
  for (const profile of profiles) {
    const transport = new TlsFingerprintTransport({
      enabled: true,
      profile,
      cloudflareSolver: Boolean(solver),
    });
    const startedAt = Date.now();
    let ok = false;
    let message = "";
    let probeMs = 0;
    try {
      await transport.prepareProxy(proxyUrl, `${chatgptBase}/`);
      ok = true;
      message = "通过";
    } catch (error) {
      message = String(error?.message || error).trim().slice(0, 300) || "检测失败";
    }
    probeMs = Date.now() - startedAt;
    const exit = transport.hasConfiguredProxy()
      ? await fetchProxyExitInfo(transport, chatgptBase)
      : { ip: null, loc: null, colo: null, error: "代理未成功配置" };
    await transport.close();
    results.push({
      profile: String(transport.profile || profile),
      ok,
      message,
      exitIp: exit.ip || null,
      exitLoc: exit.loc || null,
      exitColo: exit.colo || null,
      exitIpError: exit.error || null,
      elapsedMs: Date.now() - startedAt,
      probeMs,
    });
  }
  return results;
}

async function checkPoolProxy(proxyUrl, signal) {
  const chatgptBase = String(process.env.CHATGPT_BASE || "https://chatgpt.com").replace(/\/$/, "");
  const transport = new TlsFingerprintTransport({ enabled: true, profile: effectiveTlsProfile(), cloudflareSolver: true });
  const abort = () => { void transport.close(); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) throw new Error("检测已取消");
    let ok = false;
    let error = null;
    try {
      await transport.prepareProxy(proxyUrl, `${chatgptBase}/`);
      ok = true;
    } catch (cause) {
      error = redactProxyCheckError(cause?.message || cause, proxyUrl);
    }
    const exit = !signal.aborted && transport.hasConfiguredProxy()
      ? await fetchProxyExitInfo(transport, chatgptBase)
      : { error: "代理未成功配置" };
    return {
      ok, error, exitIp: exit.ip, exitLoc: exit.loc, exitColo: exit.colo,
      exitIpError: exit.error ? redactProxyCheckError(exit.error, proxyUrl) : null,
    };
  } finally {
    signal.removeEventListener("abort", abort);
    await transport.close();
  }
}

function redactProxyCheckError(value, proxyUrl) {
  const parsed = new URL(proxyUrl);
  let message = String(value).replaceAll(proxyUrl, `${parsed.protocol}//${parsed.host}`);
  for (const secret of [parsed.username, parsed.password]) {
    if (!secret) continue;
    message = message.replaceAll(secret, "<redacted>").replaceAll(decodeURIComponent(secret), "<redacted>");
  }
  return sanitizeLog(message).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1<redacted>@").slice(0, 300);
}

function normalizeLoginCredentials(value = {}) {
  const password = typeof value.password === "string" ? value.password : "";
  const mailRequestBody = typeof value.mailRequestBody === "string" ? value.mailRequestBody : "";
  const configuredPostUrl = mailRequestConfig.method === "POST" && validateMailApiUrl(mailRequestConfig.url)
    ? mailRequestConfig.url
    : null;
  const mailApiUrl = validateMailApiUrl(value.mailApiUrl)
    ? String(value.mailApiUrl).trim()
    : mailRequestBody && configuredPostUrl
      ? configuredPostUrl
      : null;
  const totpSecret = value.totpSecret ? normalizeTotpSecret(value.totpSecret) : "";
  const loginMode = password ? "password" : "email_otp";
  return { loginMode, mailApiUrl, mailRequestBody, password, totpSecret };
}

function restoredCredentialFlags(metadata = {}, credentials = {}) {
  const hasExplicitPasswordFlag = Object.hasOwn(metadata, "has_password");
  const hasExplicitTotpFlag = Object.hasOwn(metadata, "has_totp_key");
  return {
    hasPasswordCredential: Boolean(
      credentials.password
      || (hasExplicitPasswordFlag ? metadata.has_password : metadata.login_mode === "password" && metadata.has_stored_credentials),
    ),
    hasTotpCredential: Boolean(
      credentials.totpSecret
      || (hasExplicitTotpFlag ? metadata.has_totp_key : metadata.has_stored_credentials),
    ),
  };
}

function restoredTotpSetupState(metadata = {}, credentials = {}) {
  return {
    totpSetupSecret: null,
    totpSetupUri: null,
    totpSetupError: null,
    totpKnownEnabled: Boolean(metadata.totp_known_enabled || credentials.totpSecret),
    totpSetupAttempt: 0,
    totpResultLoading: false,
  };
}

function restoredProxyRiskState(metadata = {}) {
  const count = Number(metadata.proxy_risk_retry_count || 0);
  const connectionFailures = Number(metadata.proxy_connection_failure_count || 0);
  const networkRetries = Number(metadata.network_retry_count || 0);
  return {
    discardLoginCheckpoint: Boolean(metadata.discard_login_checkpoint),
    proxyRiskRetryCount: Number.isInteger(count) && count >= 0 ? Math.min(count, MAX_PROXY_RISK_RETRIES) : 0,
    proxyConnectionFailureCount: Number.isInteger(connectionFailures) && connectionFailures >= 0
      ? Math.min(connectionFailures, MAX_PROXY_CONNECTION_FAILURES)
      : 0,
    networkRetryCount: Number.isInteger(networkRetries) && networkRetries >= 0
      ? Math.min(networkRetries, MAX_NETWORK_RETRIES)
      : 0,
    proxyRiskRestarting: false,
    networkRetryRestarting: false,
    proxySessionAttemptIds: new Set(),
    proxyAttemptParserTail: "",
  };
}

function restoredSub2ApiReloginOperation(value) {
  if (!value || typeof value.id !== "string" || !Number.isSafeInteger(value.sub2apiAccountId) || value.sub2apiAccountId <= 0) return null;
  if (!["authorizing", "updating", "completed", "failed", "canceled"].includes(value.phase)) return null;
  if (!["pending", "updating", "succeeded", "failed", "not_started"].includes(value.updateStatus)) return null;
  return {
    id: value.id,
    sub2apiAccountId: value.sub2apiAccountId,
    restoreState: value.restoreState !== false,
    phase: value.phase,
    updateStatus: value.updateStatus,
    error: typeof value.error === "string" ? value.error : null,
    startedAt: typeof value.startedAt === "string" ? value.startedAt : null,
    completedAt: typeof value.completedAt === "string" ? value.completedAt : null,
  };
}

function restoredAutoRepairState(metadata = {}) {
  const requirements = metadata.last_auth_requirements;
  const pendingIds = Array.isArray(metadata.auto_repair_pending_account_ids)
    ? metadata.auto_repair_pending_account_ids.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
    : [];
  return {
    lastAuthAutomated: metadata.last_auth_automated === true,
    lastAuthAutomationReason: String(metadata.last_auth_automation_reason || "旧任务没有自动化参与记录"),
    lastAuthAutomatedAt: metadata.last_auth_automated_at || null,
    awaitingFirstLogin: metadata.awaiting_first_login === true,
    lastAuthRequirements: requirements && typeof requirements === "object"
      ? {
          password: Boolean(requirements.password),
          emailOtp: Boolean(requirements.emailOtp),
          mfa: Boolean(requirements.mfa),
        }
      : null,
    authAutomationAttempt: null,
    autoRepairBlocked: metadata.auto_repair_blocked === true,
    autoRepairBlockedReason: metadata.auto_repair_blocked_reason || null,
    autoRepairBlockedAt: metadata.auto_repair_blocked_at || null,
    autoRepairLastAttemptAt: metadata.auto_repair_last_attempt_at || null,
    autoRepairLastSuccessAt: metadata.auto_repair_last_success_at || null,
    autoRepairLastError: metadata.auto_repair_last_error || null,
    autoRepairPendingAccountIds: [...new Set(pendingIds)],
    autoRepairPendingBackend: metadata.auto_repair_pending_backend || null,
    autoRepairPendingMode: metadata.auto_repair_pending_mode === "single_relogin" ? "single_relogin" : null,
    sub2apiRelogin: restoredSub2ApiReloginOperation(metadata.sub2api_relogin),
    manualInputAutoRetryCount: Number(metadata.manual_input_auto_retry_count) >= 1 ? 1 : 0,
    autoRepairOperation: null,
  };
}

function restoredMissingCredentials(metadata = {}, credentials = {}) {
  const missing = [];
  const passwordRequired = Object.hasOwn(metadata, "has_password")
    ? metadata.has_password
    : metadata.login_mode === "password" && metadata.has_stored_credentials;
  const totpRequired = Object.hasOwn(metadata, "has_totp_key")
    ? metadata.has_totp_key
    : metadata.has_stored_credentials && !passwordRequired;
  if (passwordRequired && !credentials.password) missing.push("密码");
  if (totpRequired && !credentials.totpSecret) missing.push("2FA 密钥");
  if (metadata.proxy_configured && !credentials.proxyUrl) missing.push("代理 IP");
  return missing;
}

function normalizeTotpSecret(value, lineNumber = null) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  if (!/^[A-Z2-7]{16,128}$/.test(normalized)) {
    const prefix = lineNumber ? `第 ${lineNumber} 行` : "";
    throw httpError(400, `${prefix}2FA 密钥格式错误，只能包含 Base32（基础三十二进制）的 A-Z 和 2-7`);
  }
  return normalized;
}

function parseBatchEntries(value, requestConfig = {}) {
  const lines = String(value || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) throw httpError(400, "请至少输入一行账号信息");
  if (lines.length > MAX_BATCH_JOBS) throw httpError(400, `一次最多添加 ${MAX_BATCH_JOBS} 条任务`);

  const entries = lines.map((line, index) => (
    requestConfig.method === "POST" && !isEmail(line)
      ? parsePostMailAccountLine(line, index + 1, requestConfig)
      : parseSmartAccountLine(line, index + 1)
  ));

  const unique = new Map();
  entries.forEach((entry) => unique.set(entry.email.toLowerCase(), entry));
  return [...unique.values()];
}

function parsePostMailAccountLine(line, lineNumber, requestConfig) {
  if (!validateMailApiUrl(requestConfig.url)) {
    throw httpError(400, "POST 邮件接码模式需要先在控制台配置统一请求 URL");
  }
  const fields = line.split("----").map((value) => value.trim());
  if (fields.length < 2) {
    throw httpError(400, `第 ${lineNumber} 行格式错误，POST 邮件接码请使用 邮箱----编码请求体`);
  }
  const emailFields = fields.map((value, index) => ({ value, index })).filter((field) => isEmail(field.value));
  if (emailFields.length !== 1) throw httpError(400, `第 ${lineNumber} 行必须包含一个独立邮箱`);
  const emailField = emailFields[0];
  const remaining = fields
    .map((value, index) => ({ value, index }))
    .filter((field) => field.index !== emailField.index && field.value);
  if (!remaining.length) throw httpError(400, `第 ${lineNumber} 行缺少 POST 请求体`);

  let totpField = null;
  if (remaining.length >= 2) {
    const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
    if (totpCandidates.length === 1) totpField = totpCandidates[0];
  }
  const bodyAndPassword = remaining.filter((field) => field !== totpField);
  const recognizableBodies = bodyAndPassword.filter((field) => looksLikeEncodedMailRequestBody(field.value));
  const bodyField = recognizableBodies.length === 1 ? recognizableBodies[0] : bodyAndPassword.at(-1);
  const passwordFields = bodyAndPassword.filter((field) => field !== bodyField);
  if (passwordFields.length > 1) {
    throw httpError(400, `第 ${lineNumber} 行无法区分密码和 POST 请求体，请将编码请求体放在最后`);
  }
  const mailRequestBody = bodyField?.value || "";
  const password = passwordFields[0]?.value || "";
  if (Buffer.byteLength(mailRequestBody) > MAX_MAIL_REQUEST_BODY_BYTES) {
    throw httpError(400, `第 ${lineNumber} 行 POST 请求体不能超过 64 KB`);
  }
  return {
    email: emailField.value,
    loginMode: password ? "password" : "email_otp",
    mailApiUrl: requestConfig.url,
    mailRequestBody,
    password,
    totpSecret: totpField ? normalizeTotpSecret(totpField.value, lineNumber) : "",
  };
}

function looksLikeEncodedMailRequestBody(value) {
  const text = String(value || "").trim();
  if (!text) return false;
  if (/^[{\[]/.test(text)) {
    try {
      JSON.parse(text);
      return true;
    } catch {}
  }
  if (/(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(text) || /%[0-9A-F]{2}/i.test(text)) return true;
  const compact = text.replace(/\s+/g, "");
  if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact) && compact.length >= 12) {
    try {
      const decoded = Buffer.from(compact.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").trim();
      return /^[{\[]/.test(decoded) || /(?:^|&)[^=&\s]+=[^&]*(?:&|$)/.test(decoded);
    } catch {}
  }
  return false;
}

function parseSmartAccountLine(line, lineNumber) {
  if (isEmail(line)) {
    return {
      email: line,
      loginMode: "email_otp",
      mailApiUrl: null,
      password: "",
      totpSecret: "",
      preserveExistingCredentials: true,
    };
  }

  const parsed = accountDelimiterCandidates(line)
    .map((delimiter) => parseAccountLineWithDelimiter(line, delimiter, lineNumber))
    .filter(Boolean);
  const ambiguity = parsed.find((candidate) => candidate.ambiguity);
  if (ambiguity) throw httpError(400, `第 ${lineNumber} 行${ambiguity.ambiguity}`);

  const candidates = parsed
    .sort(compareAccountParseCandidates);
  if (!candidates.length) {
    const unsupportedHyphenRun = [...line.matchAll(/-+/g)].find((match) => (
      match[0].length === 5 || match[0].length > 8
    ));
    if (unsupportedHyphenRun) {
      throw httpError(400, `第 ${lineNumber} 行存在 ${unsupportedHyphenRun[0].length} 个连续短横线，无法确定是分隔符还是字段内容，请改用 | 或 Tab 分隔`);
    }
    throw httpError(400, `第 ${lineNumber} 行无法识别出独立邮箱和账号字段`);
  }
  const best = candidates[0];
  const conflicting = candidates.find((candidate) => (
    candidate.recognizedCount === best.recognizedCount
    && accountParseSignature(candidate) !== accountParseSignature(best)
  ));
  if (conflicting) {
    throw httpError(400, `第 ${lineNumber} 行存在多种可能的字段分隔方式，请改用 ---- 明确分隔`);
  }
  if (passwordContainsStructuredField(best.entry.password)) {
    throw httpError(400, `第 ${lineNumber} 行似乎混用了多种分隔符，密码中又识别到 URL 或 2FA 密钥，请统一改用 ---- 分隔`);
  }
  return best.entry;
}

function accountDelimiterCandidates(line) {
  const candidates = [
    { id: "hyphen-4", split: (value) => splitHyphenDelimitedLine(value, 4), priority: 110 },
    { id: "hyphen-3", split: (value) => splitHyphenDelimitedLine(value, 3), priority: 105 },
    { id: "hyphen-mixed", split: (value) => splitMixedHyphenDelimitedLine(value), priority: 100 },
    { id: "tab", pattern: /\t+/g, priority: 80 },
    { id: "pipe", pattern: /\|+/g, priority: 70 },
    { id: "double-colon", pattern: /:{2,}/g, priority: 65 },
    { id: "semicolon", pattern: /[;；]+/g, priority: 60 },
    { id: "comma", pattern: /[,，]+/g, priority: 55 },
    { id: "spaces", pattern: / {2,}/g, priority: 40 },
  ];
  const repeated = line.match(/([#~^*])\1+/g) || [];
  for (const delimiter of new Set(repeated)) {
    candidates.push({
      id: `repeated-${delimiter[0].codePointAt(0)}`,
      pattern: new RegExp(escapeRegExp(delimiter), "g"),
      priority: 35 + delimiter.length,
    });
  }
  return candidates;
}

function parseAccountLineWithDelimiter(line, delimiter, lineNumber) {
  const split = delimiter.split ? delimiter.split(line) : splitPreservingDelimiters(line, delimiter.pattern);
  if (split.separators.length === 0) return null;
  if (split.segments.length > 64) return null;
  const fields = split.segments.map((raw, index) => ({ raw, value: raw.trim(), index, type: "plain" }));
  const emailFields = fields.filter((field) => isEmail(field.value));
  let emailRange;
  if (emailFields.length > 1) {
    // A leading email is the account; later email-like fields (e.g. password 4M93wSP8@G60E.rI) stay plain.
    if (emailFields[0].index !== 0) {
      return { ambiguity: "中识别到多个完整邮箱，无法确定哪个是账号" };
    }
    emailRange = { start: 0, end: 0, value: emailFields[0].value };
  } else {
    emailRange = findLongestEmailRange(split);
  }
  if (!emailRange) return null;
  for (let index = emailRange.start; index <= emailRange.end; index += 1) fields[index].type = "email";

  const urls = fields.filter((field) => field.type === "plain" && validateMailApiUrl(field.value));
  if (urls.length > 1) return null;
  if (["comma", "semicolon"].includes(delimiter.id) && urls.some((field) => (
    adjacentPlainFieldCanExtendUrl(fields, split, field)
  ))) {
    return { ambiguity: "中的 URL 可能包含逗号或分号，请改用 ---- 分隔字段" };
  }
  for (const field of urls) field.type = "mail_api";

  const remaining = fields.filter((field) => field.type === "plain" && field.value);
  const totpCandidates = remaining.filter((field) => isTotpSecretCandidate(field.value));
  const emptyFieldPresent = fields.some((field) => !field.value);
  let totp = null;
  let totpValue = "";
  if (totpCandidates.length === 1) {
    const candidate = totpCandidates[0];
    const otherPlain = remaining.filter((field) => field !== candidate);
    const followsMailApi = urls.some((field) => field.index < candidate.index);
    if (otherPlain.length > 0 || followsMailApi || emptyFieldPresent) {
      totp = candidate;
      totp.type = "totp";
      totpValue = totp.value;
    }
  } else if (totpCandidates.length > 1) {
    // A password can look like Base32. In email----password----2FA, a URL may precede or follow 2FA.
    const conventionalPasswordTotp = delimiter.id.startsWith("hyphen-")
      && fields.length === 3 + urls.length
      && emailRange.start === 0
      && emailRange.end === 0
      && totpCandidates.length === 2
      && totpCandidates[0].index === 1;
    if (!conventionalPasswordTotp) return null;
    totp = totpCandidates[1];
    totp.type = "totp";
    totpValue = totp.value;
  }
  if (!totp && delimiter.id === "spaces") {
    const groupedTotp = findGroupedTotpCandidate(fields, split);
    if (groupedTotp) {
      const outsidePlain = remaining.filter((field) => (
        field.index < groupedTotp.start || field.index > groupedTotp.end
      ));
      if (outsidePlain.length > 0 || urls.length > 0 || emptyFieldPresent) {
        for (let index = groupedTotp.start; index <= groupedTotp.end; index += 1) fields[index].type = "totp";
        totp = fields[groupedTotp.start];
        totpValue = groupedTotp.value;
      }
    }
  }

  const passwordFields = fields.filter((field) => field.type === "plain" && field.value);
  if (passwordFields.length && !indexesAreContiguous(passwordFields.map((field) => field.index))) return null;
  const password = passwordFields.length
    ? reconstructSegmentRange(split, passwordFields[0].index, passwordFields.at(-1).index).trim()
    : "";
  if (!password && !urls.length && !totp) return null;

  const recognizedCount = 1 + urls.length + Number(Boolean(totp));
  const score = recognizedCount * 1_000
    + Number(Boolean(password)) * 100
    + delimiter.priority
    - Math.max(0, split.separators.length - 3);
  return {
    score,
    recognizedCount,
    delimiter: delimiter.id,
    entry: {
      email: emailRange.value,
      loginMode: password ? "password" : "email_otp",
      mailApiUrl: urls[0]?.value || null,
      password,
      totpSecret: totp ? normalizeTotpSecret(totpValue, lineNumber) : "",
    },
  };
}

function splitHyphenDelimitedLine(line, width) {
  return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
    if (match[0].length === width) return [{ index: match.index, value: match[0] }];
    if (match[0].length === width * 2) {
      return [
        { index: match.index, value: "-".repeat(width) },
        { index: match.index + width, value: "-".repeat(width) },
      ];
    }
    return [];
  }));
}

function splitMixedHyphenDelimitedLine(line) {
  return splitWithSelectedMatches(line, [...line.matchAll(/-+/g)].flatMap((match) => {
    const length = match[0].length;
    if (length === 3 || length === 4) return [{ index: match.index, value: match[0] }];
    if (length >= 6 && length <= 8) {
      const firstLength = length === 6 ? 3 : 4;
      return [
        { index: match.index, value: "-".repeat(firstLength) },
        { index: match.index + firstLength, value: "-".repeat(length - firstLength) },
      ];
    }
    return [];
  }));
}

function splitWithSelectedMatches(line, matches) {
  const segments = [];
  const separators = [];
  let cursor = 0;
  for (const match of matches) {
    segments.push(line.slice(cursor, match.index));
    separators.push(match.value);
    cursor = match.index + match.value.length;
  }
  segments.push(line.slice(cursor));
  return { segments, separators };
}

function splitPreservingDelimiters(line, pattern) {
  const segments = [];
  const separators = [];
  pattern.lastIndex = 0;
  let cursor = 0;
  for (const match of line.matchAll(pattern)) {
    segments.push(line.slice(cursor, match.index));
    separators.push(match[0]);
    cursor = match.index + match[0].length;
  }
  segments.push(line.slice(cursor));
  return { segments, separators };
}

function reconstructSegmentRange(split, start, end) {
  let result = split.segments[start];
  for (let index = start; index < end; index += 1) {
    result += split.separators[index] + split.segments[index + 1];
  }
  return result;
}

function findLongestEmailRange(split) {
  const candidates = [];
  for (let start = 0; start < split.segments.length; start += 1) {
    for (let end = start; end < split.segments.length; end += 1) {
      const value = reconstructSegmentRange(split, start, end).trim();
      const atCount = (value.match(/@/g) || []).length;
      if (atCount > 1) break;
      if (atCount === 1 && isEmail(value)) candidates.push({ start, end, value });
    }
  }
  if (!candidates.length) return null;
  const leadingCandidates = candidates.filter((candidate) => candidate.start === 0);
  const standaloneCandidates = candidates.filter((candidate) => candidate.start === candidate.end);
  // A complete segment is a stronger signal than a longer range. Otherwise a
  // dotted password can be appended to a valid email and still look like a
  // valid domain (for example, email----r7.UjRUWVVS).
  const preferred = standaloneCandidates.length ? standaloneCandidates : leadingCandidates;
  if (!preferred.length) return null;
  preferred.sort((left, right) => (
    right.value.length - left.value.length
    || (right.end - right.start) - (left.end - left.start)
    || left.start - right.start
  ));
  const best = preferred[0];
  const conflicting = preferred.find((candidate) => (
    candidate.value.length === best.value.length && candidate.value.toLowerCase() !== best.value.toLowerCase()
  ));
  return conflicting ? null : best;
}

function adjacentPlainFieldCanExtendUrl(fields, split, urlField) {
  for (const adjacentIndex of [urlField.index - 1, urlField.index + 1]) {
    const adjacent = fields[adjacentIndex];
    if (!adjacent || adjacent.type !== "plain" || !adjacent.value) continue;
    const start = Math.min(urlField.index, adjacentIndex);
    const end = Math.max(urlField.index, adjacentIndex);
    if (validateMailApiUrl(reconstructSegmentRange(split, start, end).trim())) return true;
  }
  return false;
}

function findGroupedTotpCandidate(fields, split) {
  const candidates = [];
  for (let start = 0; start < fields.length; start += 1) {
    if (fields[start].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[start].value)) continue;
    for (let end = start + 1; end < fields.length; end += 1) {
      if (fields[end].type !== "plain" || !/^[A-Z2-7=]{4,8}$/i.test(fields[end].value)) break;
      const value = reconstructSegmentRange(split, start, end);
      if (isTotpSecretCandidate(value)) candidates.push({ start, end, value });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((left, right) => (right.end - right.start) - (left.end - left.start));
  const best = candidates[0];
  return candidates.some((candidate) => (
    candidate !== best
    && candidate.end - candidate.start === best.end - best.start
    && (candidate.start !== best.start || candidate.end !== best.end)
  )) ? null : best;
}

function isTotpSecretCandidate(value) {
  const normalized = String(value || "").toUpperCase().replace(/[\s=]/g, "");
  return /^[A-Z2-7]{16,128}$/.test(normalized);
}

function passwordContainsStructuredField(password) {
  const text = String(password || "");
  if (!text) return false;
  const patterns = [/-{3,4}/g, /\|+/g, /:{2,}/g, /[;；]+/g, /[,，]+/g, / {2,}/g];
  return patterns.some((pattern) => {
    const split = splitPreservingDelimiters(text, pattern);
    return split.separators.length > 0 && split.segments.some((segment) => (
      validateMailApiUrl(segment.trim()) || isTotpSecretCandidate(segment.trim())
    ));
  });
}

function indexesAreContiguous(indexes) {
  return indexes.every((value, index) => index === 0 || value === indexes[index - 1] + 1);
}

function compareAccountParseCandidates(left, right) {
  return right.score - left.score || left.delimiter.localeCompare(right.delimiter);
}

function accountParseSignature(candidate) {
  const { email, mailApiUrl, mailRequestBody, password, totpSecret } = candidate.entry;
  return JSON.stringify({ email: email.toLowerCase(), mailApiUrl, mailRequestBody, password, totpSecret });
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function updateJobCredentials(job, credentials, options = {}) {
  if (credentials.preserveExistingCredentials) await reloadMissingJobCredentials(job);
  const normalized = credentials.preserveExistingCredentials
    ? normalizeLoginCredentials({
        password: job.password,
        mailApiUrl: job.mailApiUrl,
        mailRequestBody: job.mailRequestBody,
        totpSecret: job.totpSecret,
      })
    : normalizeLoginCredentials(credentials);
  const nextProxyUrl = options.hasProxyUpdate ? resolveAccountProxyUrl(options.proxyUrl) : job.proxyUrl;
  const changed = job.loginMode !== normalized.loginMode
    || job.mailApiUrl !== normalized.mailApiUrl
    || job.mailRequestBody !== normalized.mailRequestBody
    || job.password !== normalized.password
    || job.totpSecret !== normalized.totpSecret
    || job.proxyUrl !== nextProxyUrl
    || Boolean(options.hasProxyUpdate && job.fallbackProxyUrl);
  await saveStoredLoginCredentials(job.email, { ...normalized, proxyUrl: nextProxyUrl });
  if (!changed) return;
  stopMailPolling(job);
  job.loginMode = normalized.loginMode;
  job.mailApiUrl = normalized.mailApiUrl;
  job.mailRequestBody = normalized.mailRequestBody;
  job.password = normalized.password;
  job.totpSecret = normalized.totpSecret;
  job.hasPasswordCredential = Boolean(normalized.password);
  job.hasTotpCredential = Boolean(normalized.totpSecret);
  job.proxyUrl = nextProxyUrl;
  if (options.hasProxyUpdate) job.fallbackProxyUrl = null;
  job.mailSeenCandidateKeys.clear();
  job.mailCandidateCounts.clear();
  job.mailStatus = job.mailApiUrl ? "baseline" : "manual";
  job.mailApiError = null;
  recordJobOperation(job, "account_update");
  appendJobLog(job, "[account] 登录方式与验证资料已按邮箱唯一键更新，敏感字段未写入日志。\n");
  if (isActive(job.status) && job.status !== "queued") {
    restartJobAfterConfigurationUpdate(job);
  } else {
    touch(job);
    await saveJobMetadata(job);
  }
}

async function updateJobProxy(job, proxyUrl) {
  if (job.proxyUrl === proxyUrl && !job.fallbackProxyUrl) return;
  job.proxyUrl = proxyUrl;
  job.fallbackProxyUrl = null;
  await saveStoredLoginCredentials(job.email, job);
  recordJobOperation(job, "proxy_update");
  appendJobLog(
    job,
    proxyUrl
      ? `[proxy] 账号代理配置已更新（${formatProxyHostPort(proxyUrl)}）。\n`
      : "[proxy] 账号代理配置已清空（使用本机直连）。\n",
  );
  if (isActive(job.status) && job.status !== "queued") {
    restartJobAfterConfigurationUpdate(job);
  } else {
    touch(job);
    await saveJobMetadata(job);
  }
}

function restartJobAfterConfigurationUpdate(job) {
  stopMailPolling(job);
  releaseSmsNumber(job, "idle");
  job.queueRunId = null;
  job.runId = crypto.randomUUID();
  job.child?.kill("SIGTERM");
  job.child = null;
  job.lastError = null;
  job.parserTail = "";
  job.currentPhone = null;
  job.phoneError = null;
  job.securityCheckRequired = false;
  job.restartRequired = false;
  job.attempt += 1;
  job.manualInputAutoRetryCount = 0;
  beginAuthorizationAutomationAttempt(job, "configuration_update");
  appendJobLog(job, "[account] 已停止使用旧配置的登录进程，并使用新配置重新排队。\n");
  enqueueJob(job, "full", "账号资料已更新，正在重新建立登录会话");
}

async function saveJobMetadata(job) {
  if (job.deleted) return;
  job.metadataWritePromise = (job.metadataWritePromise || Promise.resolve())
    .catch(() => {})
    .then(async () => {
      if (job.deleted) return;
      const metadataPath = path.join(path.dirname(job.outputPath), JOB_META_FILENAME);
      const data = {
        version: 1,
        email: job.email,
        status: job.status,
        prompt: job.prompt || null,
        last_error: job.lastError || null,
        result_saved: Boolean(job.resultSaved),
        completed_at: job.completedAt || null,
        plan_type: job.planType || null,
        subscription_expires_at: job.subscriptionExpiresAt || null,
        attempt: Number(job.attempt || 1),
        security_check_required: Boolean(job.securityCheckRequired),
        queued_mode: job.queuedMode || null,
        queued_at: job.queuedAt || null,
        created_at: job.createdAt,
        last_operation_at: job.lastOperationAt || job.createdAt,
        last_operation_type: job.lastOperationType || "initial_authorization",
        login_mode: job.loginMode || null,
        mail_api_url: job.mailApiUrl || null,
        mail_request_body: job.mailRequestBody || null,
        has_stored_credentials: Boolean(job.password || job.totpSecret),
        has_password: Boolean(job.password || job.hasPasswordCredential),
        has_totp_key: Boolean(job.totpSecret || job.hasTotpCredential),
        totp_known_enabled: Boolean(job.totpKnownEnabled || job.totpSecret || job.hasTotpCredential),
        password_add_error: job.passwordAddError || null,
        password_added_at: job.passwordAddedAt || null,
        login_checkpoint_available: Boolean(job.loginCheckpointAvailable),
        discard_login_checkpoint: Boolean(job.discardLoginCheckpoint || job.fallbackProxyUrl),
        proxy_risk_retry_count: Number(job.proxyRiskRetryCount || 0),
        proxy_connection_failure_count: Number(job.proxyConnectionFailureCount || 0),
        network_retry_count: Number(job.networkRetryCount || 0),
        proxy_configured: Boolean(job.proxyUrl),
        sms_provider_id: job.smsProviderId || null,
        sms_provider_name: job.smsProviderName || null,
        sms_service_label: job.smsServiceLabel || null,
        sms_order_id: job.smsOrderId || null,
        sms_number: job.smsNumber || null,
        sms_status: job.smsStatus || null,
        last_auth_automated: Boolean(job.lastAuthAutomated),
        last_auth_automation_reason: job.lastAuthAutomationReason || null,
        last_auth_automated_at: job.lastAuthAutomatedAt || null,
        last_auth_requirements: job.lastAuthRequirements || null,
        awaiting_first_login: Boolean(job.awaitingFirstLogin),
        auto_repair_blocked: Boolean(job.autoRepairBlocked),
        auto_repair_blocked_reason: job.autoRepairBlockedReason || null,
        auto_repair_blocked_at: job.autoRepairBlockedAt || null,
        auto_repair_last_attempt_at: job.autoRepairLastAttemptAt || null,
        auto_repair_last_success_at: job.autoRepairLastSuccessAt || null,
        auto_repair_last_error: job.autoRepairLastError || null,
        auto_repair_pending_account_ids: job.autoRepairPendingAccountIds || [],
        auto_repair_pending_backend: job.autoRepairPendingBackend || null,
        auto_repair_pending_mode: job.autoRepairPendingMode || null,
        sub2api_relogin: publicSub2ApiReloginOperation(job),
        manual_input_auto_retry_count: job.manualInputAutoRetryCount || 0,
        updated_at: new Date().toISOString(),
      };
      const tempPath = `${metadataPath}.${process.pid}.${crypto.randomUUID()}.tmp`;
      await fsPromises.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      await fsPromises.rename(tempPath, metadataPath);
    });
  return job.metadataWritePromise;
}

async function saveStoredLoginCredentials(email, credentials = {}) {
  const password = typeof credentials.password === "string" ? credentials.password : "";
  const totpSecret = credentials.totpSecret ? normalizeTotpSecret(credentials.totpSecret) : "";
  const proxyUrl = credentials.proxyUrl ? normalizeProxyUrl(credentials.proxyUrl) : "";
  if (!password && !totpSecret && !proxyUrl) {
    await deleteStoredLoginCredentials(email);
    return true;
  }
  try {
    await credentialStore.save(email, { password, totpSecret, proxyUrl });
  } catch (error) {
    if (error?.status === 501) return false;
    throw error;
  }
  return true;
}

async function loadStoredLoginCredentials(email) {
  try {
    const data = await credentialStore.load(email);
    return {
      password: typeof data.password === "string" ? data.password : "",
      totpSecret: data.totpSecret ? normalizeTotpSecret(data.totpSecret) : "",
      proxyUrl: data.proxyUrl ? normalizeProxyUrl(data.proxyUrl) : null,
    };
  } catch {
    return { password: "", totpSecret: "", proxyUrl: null };
  }
}

async function deleteStoredLoginCredentials(email) {
  await credentialStore.delete(email);
}

async function loadMailboxBaseline(job) {
  try {
    const candidates = await fetchMailboxOtpCandidates(mailApiUrlForJob(job), {
      request: mailRequestForJob(job),
    });
    candidates.forEach((candidate) => job.mailSeenCandidateKeys.add(candidate.key));
    job.mailStatus = "ready";
    job.mailApiError = null;
    appendJobLog(job, `[mail] 已记录收码接口中的 ${candidates.length} 个旧邮件验证码标识，等待新邮件。\n`);
  } catch (error) {
    job.mailStatus = "error";
    job.mailApiError = safeMailError(error);
    appendJobLog(job, `[mail] 首次读取收码接口失败：${job.mailApiError}\n`);
  }
  touch(job);
}

async function beginMailPolling(job) {
  if (!mailApiUrlForJob(job) || job.mailPollRunning || job.status !== "email_otp") return;
  clearTimeout(job.inputWaitTimer);
  job.inputWaitTimer = null;
  job.mailPollRunning = true;
  job.mailStatus = "polling";
  job.mailApiError = null;
  const runId = job.runId;
  const pollToken = crypto.randomUUID();
  const startedAt = Date.now();
  if (!job.mailPollCycleStartedAt) job.mailPollCycleStartedAt = startedAt;
  const roundDeadline = startedAt + MAIL_POLL_ROUND_TIMEOUT_MS;
  const totalDeadline = Math.max(
    startedAt + MAIL_POLL_INTERVAL_MS,
    job.mailPollCycleStartedAt + MAIL_POLL_TIMEOUT_MS,
  );
  const deadline = Math.min(roundDeadline, totalDeadline);
  job.mailPollToken = pollToken;
  touch(job);

  try {
    while (
      job.mailPollToken === pollToken &&
      job.status === "email_otp" &&
      job.runId === runId &&
      job.child &&
      Date.now() < deadline
    ) {
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) break;
      try {
        const candidates = filterMailboxOtpCandidatesByRequestTime(
          await fetchMailboxOtpCandidates(mailApiUrlForJob(job), {
            request: mailRequestForJob(job),
            timeoutMs: Math.min(MAIL_FETCH_TIMEOUT_MS, Math.max(200, remainingMs)),
          }),
          job.mailOtpRequestedAt,
        );
        if (job.mailPollToken !== pollToken || job.status !== "email_otp" || job.runId !== runId || !job.child) return;
        const unseen = candidates.filter((candidate) => !job.mailSeenCandidateKeys.has(candidate.key));
        let fresh = unseen.find((candidate) => candidate.score >= 12);
        if (!fresh) {
          unseen.forEach((candidate) => {
            job.mailCandidateCounts.set(candidate.key, (job.mailCandidateCounts.get(candidate.key) || 0) + 1);
          });
          fresh = unseen.find((candidate) => (job.mailCandidateCounts.get(candidate.key) || 0) >= 2);
        }
        job.mailApiError = null;
        if (fresh) {
          job.mailSeenCandidateKeys.add(fresh.key);
          job.mailCandidateCounts.delete(fresh.key);
          job.mailPollResendCount = 0;
          job.mailPollCycleStartedAt = null;
          job.mailStatus = "found";
          markAuthorizationRequirement(job, "emailOtp");
          markAuthorizationAutomatic(job, "emailOtp");
          job.parserTail = "";
          appendJobLog(job, "[mail] 已从收码接口自动取得新验证码并提交。\n");
          setStage(job, "working", "已自动获取邮箱验证码，正在验证");
          job.child.stdin.write(`${fresh.code}\n`);
          return;
        }
      } catch (error) {
        if (job.mailPollToken !== pollToken || job.status !== "email_otp" || job.runId !== runId) return;
        job.mailStatus = "error";
        job.mailApiError = safeMailError(error);
        touch(job);
      }
      const sleepMs = Math.min(MAIL_POLL_INTERVAL_MS, Math.max(0, deadline - Date.now()));
      if (sleepMs > 0) await delay(sleepMs);
    }

    if (job.mailPollToken === pollToken && job.status === "email_otp" && job.runId === runId && job.child) {
      await withEmailJobLock(job.email, async () => {
        if (job.mailPollToken !== pollToken || job.status !== "email_otp" || job.runId !== runId || !job.child) return;
        // 1. First timeout triggers one automatic email OTP resend; second timeout fails the job directly.
        if ((job.mailPollResendCount || 0) < MAIL_POLL_MAX_RESENDS) {
          job.mailPollResendCount = (job.mailPollResendCount || 0) + 1;
          job.mailPollRunning = false;
          job.mailPollToken = null;
          job.mailStatus = "polling";
          job.mailApiError = null;
          job.parserTail = "";
          const roundSeconds = Math.round(MAIL_POLL_ROUND_TIMEOUT_MS / 1_000 * 10) / 10;
          appendJobLog(
            job,
            `[mail] 自动收码超过 ${roundSeconds} 秒未收到验证码，正在自动重发邮箱验证码（${job.mailPollResendCount}/${MAIL_POLL_MAX_RESENDS}）。\n`,
          );
          setStage(job, "working", "自动收码超时，正在重发邮箱验证码");
          job.child.stdin.write("r\n");
          return;
        }

        const timeoutMessage = "自动收码超时，重发邮箱验证码后仍未收到验证码";
        job.mailPollRunning = false;
        job.mailPollToken = null;
        job.mailPollCycleStartedAt = null;
        job.mailStatus = "timeout";
        job.mailApiError = timeoutMessage;
        appendJobLog(job, `[mail] ${timeoutMessage}，判定任务失败。\n`);
        const child = job.child;
        const mode = job.runMode;
        job.runId = crypto.randomUUID();
        job.queueRunId = null;
        job.child = null;
        child?.kill("SIGTERM");
        if (mode === "password_add") {
          restorePasswordAddFailure(job, timeoutMessage);
        } else if (mode === "totp_setup") {
          restoreTotpSetupFailure(job, timeoutMessage);
        } else {
          failJob(job, timeoutMessage);
          await finishSub2ApiAutoRepairFailure(job);
          await saveJobMetadata(job);
        }
        scheduleQueuedJobs();
      });
    }
  } finally {
    if (job.mailPollToken === pollToken) {
      job.mailPollRunning = false;
      job.mailPollToken = null;
      touch(job);
    }
  }
}

function stopMailPolling(job) {
  if (!job.mailApiUrl) return;
  job.mailPollToken = null;
  job.mailPollRunning = false;
  if (job.mailStatus === "polling") job.mailStatus = "stopped";
}

function appendJobLog(job, text) {
  job.logs = `${job.logs}${sanitizeLog(text)}`.slice(-MAX_LOG_CHARS);
}

function safeMailError(error) {
  const message = String(error?.message || "读取收码接口失败");
  return message.replace(/https?:\/\/\S+/gi, "<已隐藏接口地址>").slice(0, 180);
}

function normalizeMailRequestConfig(value) {
  const config = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const method = String(config.method || "GET").trim().toUpperCase();
  if (!["GET", "POST"].includes(method)) throw httpError(400, "邮件接码请求方式只支持 GET 或 POST");

  const sourceHeaders = config.headers == null ? {} : config.headers;
  if (!sourceHeaders || typeof sourceHeaders !== "object" || Array.isArray(sourceHeaders)) {
    throw httpError(400, "邮件接码请求头必须是 JSON 对象");
  }
  const entries = Object.entries(sourceHeaders);
  if (entries.length > MAX_MAIL_REQUEST_HEADERS) {
    throw httpError(400, `邮件接码请求头最多配置 ${MAX_MAIL_REQUEST_HEADERS} 项`);
  }
  const headers = {};
  for (const [rawName, rawValue] of entries) {
    const name = String(rawName || "").trim().toLowerCase();
    if (!/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(name)) throw httpError(400, `无效的请求头名称：${rawName}`);
    if (FORBIDDEN_MAIL_REQUEST_HEADERS.has(name)) throw httpError(400, `请求头 ${rawName} 由请求库自动管理，不能手动配置`);
    if (typeof rawValue !== "string" && typeof rawValue !== "number" && typeof rawValue !== "boolean") {
      throw httpError(400, `请求头 ${rawName} 的值必须是文本或数字`);
    }
    const headerValue = String(rawValue);
    if (/\r|\n/.test(headerValue)) throw httpError(400, `请求头 ${rawName} 不能包含换行符`);
    if (Buffer.byteLength(headerValue) > 8 * 1024) throw httpError(400, `请求头 ${rawName} 的值过长`);
    headers[name] = headerValue;
  }

  const url = String(config.url || "").trim();
  if (method === "POST" && !validateMailApiUrl(url)) {
    throw httpError(400, "POST 邮件接码模式必须配置有效的 HTTP 或 HTTPS 请求 URL");
  }
  return { method, url: validateMailApiUrl(url) ? url : null, headers };
}

function mailRequestForJob(job) {
  return {
    method: mailRequestConfig.method,
    headers: mailRequestConfig.headers,
    body: mailRequestConfig.method === "POST" ? job.mailRequestBody || "" : "",
  };
}

function mailApiUrlForJob(job) {
  return mailRequestConfig.method === "POST" && validateMailApiUrl(mailRequestConfig.url)
    ? mailRequestConfig.url
    : job.mailApiUrl;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sortNewestFirst(a, b) {
  return b.createdAt.localeCompare(a.createdAt);
}

async function fileExists(filePath) {
  try {
    await fsPromises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJson(req) {
  let raw = "";
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 1_000_000) throw httpError(413, "Request body is too large");
  }
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw httpError(400, "Invalid JSON body");
  }
}

function sendJson(res, status, data, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(body);
}

function consoleFeatures() {
  return {
    retry: true,
    regenerate: true,
    phoneContext: true,
    batchDownload: true,
    bulkActions: true,
    pagination: true,
    uniqueEmail: true,
    smsProviders: publicSmsProviderDefinitions(),
    queue: true,
    sourceExport: true,
    cancelAll: true,
    sub2apiUpload: true,
    sub2apiMonitor: true,
    tlsFingerprint: true,
    totpSetup: true,
    passwordAdd: true,
    forceRelogin: true,
  };
}

function loadEnvFile(filePath) {
  // 启动时加载项目根目录 .env；已有命令行环境变量优先，不覆盖。
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const separator = line.indexOf("=");
    if (separator <= 0) continue;
    const key = line.slice(0, separator).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || process.env[key] !== undefined) continue;
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

function readConsolePassword(argv, env) {
  const inlineArg = argv.find((item) => item.startsWith("--console-password="));
  const flagIndex = argv.indexOf("--console-password");
  const fromArg = inlineArg?.slice("--console-password=".length)
    || (flagIndex >= 0 ? argv[flagIndex + 1] : "");
  return String(fromArg || env.CONSOLE_PASSWORD || "").trim();
}

function readConsoleSession(req) {
  if (!consolePassword) return { open: true };
  const sessionId = readCookie(req, "tosub2_session");
  if (!sessionId) return null;
  const expiresAt = consoleSessions.get(sessionId);
  if (!expiresAt || expiresAt <= Date.now()) {
    consoleSessions.delete(sessionId);
    return null;
  }
  return { id: sessionId, expiresAt };
}

function readCookie(req, name) {
  const cookies = String(req.headers.cookie || "").split(";");
  for (const cookie of cookies) {
    const separator = cookie.indexOf("=");
    if (separator < 0) continue;
    if (cookie.slice(0, separator).trim() !== name) continue;
    return decodeURIComponent(cookie.slice(separator + 1).trim());
  }
  return "";
}

function consoleSessionCookie(sessionId, req) {
  const secure = isSecureRequest(req) ? "; Secure" : "";
  return `tosub2_session=${encodeURIComponent(sessionId)}; HttpOnly; Path=/; SameSite=Strict; Max-Age=${CONSOLE_SESSION_TTL_MS / 1000}${secure}`;
}

function clearConsoleSessionCookie(req) {
  const secure = isSecureRequest(req) ? "; Secure" : "";
  return `tosub2_session=; HttpOnly; Path=/; SameSite=Strict; Max-Age=0${secure}`;
}

function isSecureRequest(req) {
  const forwarded = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return forwarded === "https" || Boolean(req.socket?.encrypted);
}

function safeEqualText(left, right) {
  const leftBuffer = Buffer.from(String(left));
  const rightBuffer = Buffer.from(String(right));
  if (leftBuffer.length !== rightBuffer.length) {
    crypto.timingSafeEqual(leftBuffer, leftBuffer);
    return false;
  }
  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

proxyPool.start();

process.on("SIGINT", () => void shutdown().catch(reportShutdownFailure));
process.on("SIGTERM", () => void shutdown().catch(reportShutdownFailure));

async function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = (async () => {
    shuttingDown = true;
    queueSchedulingPaused = true;
    await proxyPool.stop();
    if (sub2ApiMonitorTimer) {
      clearInterval(sub2ApiMonitorTimer);
      sub2ApiMonitorTimer = null;
    }
    for (const controller of sub2ApiRequestControllers) controller.abort();
    await Promise.allSettled([
      sub2ApiMonitorPromise,
      ...sub2ApiRequestPromises,
      ...sub2ApiAutoRepairPromises,
    ].filter(Boolean));
    const activeJobs = [...jobs.values()].filter((job) => isActive(job.status));
    const childWaits = activeJobs
      .map((job) => job.child)
      .filter(Boolean)
      .map((child) => waitForChildExit(child, 3_000));
    await Promise.allSettled(activeJobs.map((job) => cancelJob(job)));
    await Promise.allSettled([
      ...childWaits,
      settingsWritePromise,
      ...[...jobs.values()].map((job) => job.metadataWritePromise).filter(Boolean),
    ]);
    await vite.close();
    await closeHttpServer(server);
  })();
  return shutdownPromise;
}

function waitForChildExit(child, timeoutMs) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("close", finish);
    timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish();
    }, timeoutMs);
  });
}

function closeHttpServer(httpServer) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      httpServer.closeAllConnections?.();
      resolve();
    }, 3_000);
    httpServer.close(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function reportShutdownFailure(error) {
  console.error(`[shutdown] ${error.message}`);
  process.exitCode = 1;
}
