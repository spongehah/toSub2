import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-relogin-"));
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
const requests = [];
const remoteAccounts = new Map();
const failClearOnce = new Set();
const failPutOnce = new Set();
let monitorAccountIds = new Set();
let releaseApply = null;
let blockedApplyId = null;
let child;
let childExit;
let logs = "";
let apiKey = "";

for (const [id, email] of [[101, "explicit@example.com"], [202, "search@example.com"], [201, "search@example.com"], [303, "resend@example.com"], [404, "mfa-prompt@example.com"], [505, "queued@example.com"], [606, "info-error@example.com"], [607, "info-inactive@example.com"], [608, "info-resend@example.com"], [609, "info-search@example.com"]]) {
  remoteAccounts.set(id, {
    id,
    name: `oauth---${email}`,
    platform: "openai",
    type: "oauth",
    created_at: id === 201 ? "2026-01-01T00:00:00Z" : "2026-11-23T00:00:00Z",
    status: id === 607 ? "inactive" : "error",
    schedulable: false,
    error_message: "original remote error",
    credentials: { email, chatgpt_account_id: `test-account-${email}`, custom_credential: "preserve-credential" },
    extra: { custom_setting: "preserve-me", codex_fingerprint_mode: "device" },
  });
}

const sub2api = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) : null;
    requests.push({ method: req.method, pathname: url.pathname, query: Object.fromEntries(url.searchParams), body });
    if (req.headers["x-api-key"] !== "test-admin-key") return send(res, 401, { message: "invalid admin key" });
    if (req.method === "GET" && ["/api/v1/admin/proxies", "/api/v1/admin/proxies/2"].includes(url.pathname)) {
      // Simulate a small server-side page cap. The bound proxy is on the second page.
      const detail = url.pathname.endsWith("/2");
      const page = detail ? 2 : Number(url.searchParams.get("page"));
      const proxy = { id: page, protocol: "socks5h", host: "saved-proxy.example", port: 6000, username: "remote", password: "p@ss", status: "active" };
      if (detail) return send(res, 200, { data: proxy });
      return send(res, 200, { data: { items: [proxy], total: 2, page, page_size: 1, pages: 2 } });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/admin/proxies/3") {
      return send(res, 200, { data: { id: 3, protocol: "socks5h", host: "new-proxy.example", port: 7000, status: "active" } });
    }
    if (req.method === "GET" && url.pathname === "/api/v1/admin/accounts") {
      const email = url.searchParams.get("search");
      if (email === "lookup-error@example.com") return send(res, 503, { message: "lookup unavailable" });
      const items = email ? [...remoteAccounts.values()]
        .filter((account) => account.name.includes(email))
        .sort((a, b) => b.created_at.localeCompare(a.created_at)) : [...remoteAccounts.values()].filter((account) => monitorAccountIds.has(account.id) && account.status === "error");
      return send(res, 200, { data: { items, total: items.length, page: 1, page_size: 1, pages: 1 } });
    }
    const detailMatch = /^\/api\/v1\/admin\/accounts\/(\d+)$/.exec(url.pathname);
    if (detailMatch && ["GET", "PUT"].includes(req.method)) {
      const id = Number(detailMatch[1]);
      const account = remoteAccounts.get(id);
      if (!account) return send(res, 404, { message: "remote account not found" });
      if (req.method === "PUT") {
        if (failPutOnce.delete(id)) return send(res, 500, { message: "simulated information update failure" });
        Object.assign(account, body);
      }
      return send(res, 200, { data: account });
    }
    const match = /^\/api\/v1\/admin\/accounts\/(\d+)\/(apply-oauth-credentials|clear-error|schedulable)$/.exec(url.pathname);
    if (req.method !== "POST" || !match) return send(res, 404, { message: "unexpected remote request" });
    const id = Number(match[1]);
    const account = remoteAccounts.get(id);
    if (!account) return send(res, 404, { message: "remote account not found" });
    if (match[2] === "apply-oauth-credentials") {
      if (id === blockedApplyId) await new Promise((resolve) => { releaseApply = resolve; });
      account.credentials = { ...account.credentials, ...body.credentials };
      account.extra = { ...account.extra, ...body.extra };
    } else if (match[2] === "clear-error") {
      if (failClearOnce.delete(id)) return send(res, 500, { message: "simulated clear-error failure" });
      account.status = "active";
    } else {
      account.schedulable = body.schedulable;
    }
    send(res, 200, { data: account });
  } catch (error) {
    send(res, 500, { message: error.message });
  }
});
await new Promise((resolve) => sub2api.listen(0, "127.0.0.1", resolve));
const sub2apiUrl = `http://127.0.0.1:${sub2api.address().port}`;
const protocolPath = path.join(outputRoot, "mock-relogin-protocol.mjs");
const proxyCheckControlPath = path.join(outputRoot, "proxy-check-control.json");
const proxyCheckTracePath = path.join(outputRoot, "proxy-check-trace.jsonl");
await fs.writeFile(proxyCheckControlPath, "{}");

// Blockers exercise the real queue; all authorization results use the shared protocol fixture.
await fs.writeFile(protocolPath, `
const email = process.argv[process.argv.indexOf("--email") + 1];
if (email.startsWith("blocker-")) {
  console.log("[1/5] Mock queue blocker started");
  await new Promise((resolve) => setTimeout(resolve, 60_000));
} else {
  await import(${JSON.stringify(new URL("./mock-protocol-login.mjs", import.meta.url).href)});
}
`);

try {
  await startConsole();
  const unauthorized = await fetch(`${baseUrl}/api/sub2api/relogin/status?email=explicit@example.com`);
  assert.equal(unauthorized.status, 401);
  const invalidKey = await fetch(`${baseUrl}/api/sub2api/relogin/status?email=explicit@example.com`, { headers: { "x-api-key": "invalid-key" } });
  assert.equal(invalidKey.status, 401);

  for (const body of [{}, { email: "not-an-email" }, ...[0, -1, 1.5, "101", null, Number.MAX_SAFE_INTEGER + 1].map((sub2apiAccountId) => ({ email: "explicit@example.com", sub2apiAccountId }))]) {
    const result = await api("/api/sub2api/relogin", "POST", body);
    assert.equal(result.status, 400, JSON.stringify(result.body));
    assert.equal(result.body.started, false);
    assert.equal(typeof result.body.code, "string");
  }
  const missing = await api("/api/sub2api/relogin", "POST", { email: "missing@example.com" });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.accountExists, false);
  assert.equal(missing.body.started, false);
  const missingStatus = await status("missing@example.com");
  assert.equal(missingStatus.status, 404);
  assert.equal(missingStatus.body.accountExists, false);

  const explicit = await createCompleted("explicit@example.com");
  const initialStatus = await status("explicit@example.com", true);
  assert.equal(initialStatus.status, 200);
  assert.equal(initialStatus.body.operation, null);
  assert.equal(initialStatus.body.accountExists, true);
  assert.equal(initialStatus.body.status, "completed");
  const notConfigured = await api("/api/sub2api/relogin", "POST", { email: explicit.email, sub2apiAccountId: 101 });
  assert.equal(notConfigured.status, 409);
  assert.equal(notConfigured.body.started, false);
  assert.equal(notConfigured.body.accountExists, true);
  assert.equal(requests.length, 0);

  const config = {
    baseUrl: sub2apiUrl,
    adminApiKey: "test-admin-key",
    groupIds: [777],
    codexFingerprintMode: "full",
  };
  const configured = await api("/api/sub2api/monitor", "POST", { enabled: false, config });
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  for (const restoreState of [null, "false", 0, 1, {}, []]) {
    const invalidRestoreState = await api("/api/sub2api/relogin", "POST", { email: explicit.email, sub2apiAccountId: 101, restoreState });
    assert.equal(invalidRestoreState.status, 400, JSON.stringify(invalidRestoreState.body));
    assert.equal(invalidRestoreState.body.code, "INVALID_RESTORE_STATE");
    assert.equal(invalidRestoreState.body.started, false);
  }

  // A supplied target never requires either account-list or account-detail lookup.
  blockedApplyId = 101;
  const explicitStart = await api("/api/sub2api/relogin", "POST", { email: " EXPLICIT@EXAMPLE.COM ", sub2apiAccountId: 101 });
  assert.equal(explicitStart.status, 202, JSON.stringify(explicitStart.body));
  assert.equal(explicitStart.body.started, true);
  assert.equal(explicitStart.body.email, explicit.email);
  assert.equal(explicitStart.body.operation.sub2apiAccountId, 101);
  assert.equal(explicitStart.body.operation.restoreState, true, "state recovery remains the default");
  const updating = await waitForStatus(explicit.email, (value) => value.operation?.updateStatus === "updating");
  assert.equal(updating.status, "completed", "login completion must be distinct from remote update completion");
  assert.equal(updating.operation.phase, "updating");
  assert.equal(requests.some((request) => request.method === "GET"), false);
  const duplicate = await api("/api/sub2api/relogin", "POST", { email: explicit.email, sub2apiAccountId: 101 });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.body.started, false);
  assert.equal(duplicate.body.operation.id, explicitStart.body.operation.id);
  releaseApply();
  releaseApply = null;
  blockedApplyId = null;
  const completed = await waitForStatus(explicit.email, (value) => value.operation?.updateStatus === "succeeded");
  assert.equal(completed.operation.phase, "completed");
  assert.equal(completed.operation.id, explicitStart.body.operation.id);
  assert.equal(completed.operation.sub2apiAccountId, 101);
  assert.equal(completed.operation.restoreState, true);
  assert.equal(completed.operation.error, null);
  assert.equal(typeof completed.operation.completedAt, "string");
  assertSafeStatus(completed);
  assert.deepEqual(remoteAccounts.get(101).extra, { custom_setting: "preserve-me", codex_fingerprint_mode: "full" });
  assert.deepEqual(requests.map((request) => [request.method, request.pathname]), [
    ["POST", "/api/v1/admin/accounts/101/apply-oauth-credentials"],
    ["POST", "/api/v1/admin/accounts/101/clear-error"],
    ["POST", "/api/v1/admin/accounts/101/schedulable"],
  ]);
  assert.deepEqual(requests[0].body.extra, { codex_fingerprint_mode: "full" });
  assert.equal(requests[0].body.type, "oauth");
  assert.equal(requests[0].body.credentials.email, explicit.email);
  assert.equal(requests[0].body.credentials.plan_type, "plus");
  assert.equal(requests[0].body.credentials.subscription_expires_at, "2026-12-15T00:00:00+00:00");
  assert.equal(requests[2].body.schedulable, true);

  // The lookup is a single server-filtered request; only the first/newest result is updated.
  await createCompleted("search@example.com");
  requests.length = 0;
  const searched = await api("/api/sub2api/relogin", "POST", { email: "search@example.com" });
  assert.equal(searched.status, 202, JSON.stringify(searched.body));
  assert.equal(searched.body.operation.sub2apiAccountId, 202);
  await waitForStatus("search@example.com", (value) => value.operation?.updateStatus === "succeeded");
  assert.deepEqual(requests[0].query, {
    search: "search@example.com", platform: "openai", type: "oauth", page: "1", page_size: "1", sort_by: "created_at", sort_order: "desc",
  });
  assert.equal(requests.filter((request) => request.method === "GET").length, 1);
  assert.equal(requests.some((request) => request.pathname.includes("/201/")), false);
  assert.equal(remoteAccounts.get(201).status, "error");

  for (const [email, expectedStatus] of [["remote-missing@example.com", 404], ["lookup-error@example.com", 502]]) {
    const local = await createCompleted(email);
    const before = (await status(email)).body.attempt;
    const result = await api("/api/sub2api/relogin", "POST", { email });
    assert.equal(result.status, expectedStatus, JSON.stringify(result.body));
    assert.equal(result.body.started, false);
    assert.equal(result.body.accountExists, true);
    assert.equal((await status(email)).body.attempt, before, "lookup failure must not start another login");
    assert.equal(local.email, email);
  }

  // Filling the existing concurrency limit verifies queued state and admission locking.
  const queued = await createCompleted("queued@example.com");
  const blockers = await Promise.all(Array.from({ length: 20 }, (_, i) => api("/api/jobs", "POST", { email: `blocker-${i}@example.com` })));
  const blockerIds = blockers.map((result) => {
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.job.id;
  });
  await waitFor(async () => {
    const page = await api("/api/jobs");
    return page.body.jobs.filter((job) => job.email.startsWith("blocker-") && job.status !== "queued").length === 20;
  });
  const queuedStart = await api("/api/sub2api/relogin", "POST", { email: queued.email, sub2apiAccountId: 505 });
  assert.equal(queuedStart.status, 202);
  const queuedStatus = (await status(queued.email)).body;
  assert.equal(queuedStatus.status, "queued");
  assert.ok(queuedStatus.queuePosition >= 1);
  assert.equal(queuedStatus.operation.updateStatus, "pending");
  const queuedDuplicate = await api("/api/sub2api/relogin", "POST", { email: queued.email, sub2apiAccountId: 505 });
  assert.equal(queuedDuplicate.status, 409);
  // Canceling before launch must release the repair context and allow a new operation.
  const canceledQueued = await api(`/api/jobs/${queued.id}/cancel`, "POST", {});
  assert.equal(canceledQueued.status, 200, JSON.stringify(canceledQueued.body));
  const canceledQueuedStatus = (await status(queued.email)).body;
  assert.equal(canceledQueuedStatus.status, "canceled");
  assert.equal(canceledQueuedStatus.operation.phase, "canceled");
  assert.equal(canceledQueuedStatus.operation.updateStatus, "not_started");
  const restartedQueued = await api("/api/sub2api/relogin", "POST", { email: queued.email, sub2apiAccountId: 505 });
  assert.equal(restartedQueued.status, 202, JSON.stringify(restartedQueued.body));
  assert.notEqual(restartedQueued.body.operation.id, queuedStart.body.operation.id);
  assert.equal(restartedQueued.body.status, "queued");
  await Promise.all(blockerIds.map((id) => api(`/api/jobs/${id}/cancel`, "POST", {})));
  const queuedCompleted = await waitForStatus(queued.email, (value) => value.operation?.updateStatus === "succeeded");
  assert.equal(queuedCompleted.operation.id, restartedQueued.body.operation.id);

  // Existing interactive controls remain usable after the automatic one-time restart.
  const mfa = await api("/api/jobs", "POST", { email: "mfa-prompt@example.com" });
  assert.equal(mfa.status, 201);
  // The retry counter advances before the previous prompt disappears. Wait for the new attempt.
  const waitingAfterRetry = (attempt) => waitForStatus("mfa-prompt@example.com", (value) => (
    value.attempt === attempt + 1 && value.status === "mfa_otp" && value.manualInputAutoRetryCount === 1
  ));
  await waitingAfterRetry(mfa.body.job.attempt);
  await api(`/api/jobs/${mfa.body.job.id}/cancel`, "POST", {});
  const interactive = await api("/api/sub2api/relogin", "POST", { email: "mfa-prompt@example.com", sub2apiAccountId: 404 });
  assert.equal(interactive.status, 202);
  const waiting = await waitingAfterRetry(interactive.body.attempt);
  assert.equal(waiting.requiresInput, true);
  assert.equal(waiting.inputType, "mfa_otp");
  assert.equal(waiting.operation.updateStatus, "pending");
  const entered = await api(`/api/jobs/${mfa.body.job.id}/input`, "POST", { action: "mfa_otp", value: "123456" });
  assert.equal(entered.status, 200, JSON.stringify(entered.body));
  await waitForStatus("mfa-prompt@example.com", (value) => value.operation?.updateStatus === "succeeded");

  // Information-only updates must never activate accounts or change their scheduling switch.
  for (const [id, email] of [[606, "info-error@example.com"], [607, "info-inactive@example.com"]]) {
    await createCompleted(email);
    const original = structuredClone(remoteAccounts.get(id));
    requests.length = 0;
    const informationStart = await api("/api/sub2api/relogin", "POST", { email, sub2apiAccountId: id, restoreState: false });
    assert.equal(informationStart.status, 202, JSON.stringify(informationStart.body));
    assert.equal(informationStart.body.operation.restoreState, false);
    const informationDone = await waitForStatus(email, (value) => value.operation?.updateStatus === "succeeded");
    assert.equal(informationDone.operation.restoreState, false);
    assert.equal(informationDone.operation.phase, "completed");
    const remote = remoteAccounts.get(id);
    assert.equal(remote.status, original.status);
    assert.equal(remote.schedulable, false);
    assert.equal(remote.error_message, original.error_message);
    assert.equal(remote.credentials.custom_credential, "preserve-credential");
    assert.equal(remote.credentials.access_token, `test-access-${email}`);
    assert.equal(remote.credentials.plan_type, "plus");
    assert.equal(remote.credentials.subscription_expires_at, "2026-12-15T00:00:00+00:00");
    assert.deepEqual(remote.extra, { custom_setting: "preserve-me", codex_fingerprint_mode: "full" });
    assert.deepEqual(requests.map((request) => [request.method, request.pathname]), [
      ["GET", `/api/v1/admin/accounts/${id}`],
      ["PUT", `/api/v1/admin/accounts/${id}`],
    ]);
    assert.deepEqual(Object.keys(requests[1].body).sort(), ["credentials", "extra"]);
    assert.equal(requests[1].body.credentials.custom_credential, "preserve-credential");
    assert.equal(requests[1].body.extra.custom_setting, "preserve-me");
  }

  // A supplied ID belonging to another email must not overwrite that account's credentials.
  await createCompleted("wrong-target@example.com");
  const wrongTargetBefore = structuredClone(remoteAccounts.get(606));
  requests.length = 0;
  const wrongTarget = await api("/api/sub2api/relogin", "POST", { email: "wrong-target@example.com", sub2apiAccountId: 606, restoreState: false });
  assert.equal(wrongTarget.status, 202, JSON.stringify(wrongTarget.body));
  const wrongTargetFailed = await waitForStatus("wrong-target@example.com", (value) => value.operation?.updateStatus === "failed");
  assert.equal(wrongTargetFailed.status, "completed");
  assert.equal(wrongTargetFailed.operation.phase, "failed");
  assert.equal(wrongTargetFailed.operation.restoreState, false);
  assert.deepEqual(requests.map((request) => [request.method, request.pathname]), [["GET", "/api/v1/admin/accounts/606"]]);
  assert.deepEqual(remoteAccounts.get(606), wrongTargetBefore);

  // Omitting the target ID keeps the same server-filtered lookup for information-only updates.
  await createCompleted("info-search@example.com");
  requests.length = 0;
  const informationSearch = await api("/api/sub2api/relogin", "POST", { email: "info-search@example.com", restoreState: false });
  assert.equal(informationSearch.status, 202, JSON.stringify(informationSearch.body));
  assert.equal(informationSearch.body.operation.sub2apiAccountId, 609);
  assert.equal(informationSearch.body.operation.restoreState, false);
  await waitForStatus("info-search@example.com", (value) => value.operation?.updateStatus === "succeeded");
  assert.equal(requests[0].method, "GET");
  assert.equal(requests[0].query.search, "info-search@example.com");
  assert.equal(requests.filter((request) => request.method === "PUT").length, 1);
  assert.equal(requests.some((request) => request.method === "POST"), false);
  assert.equal(remoteAccounts.get(609).status, "error");
  assert.equal(remoteAccounts.get(609).schedulable, false);
  assert.equal(remoteAccounts.get(609).error_message, "original remote error");

  // Failed information-only writes retain the selected behavior across restart and pending resend.
  await createCompleted("info-resend@example.com");
  failPutOnce.add(608);
  const informationResend = await api("/api/sub2api/relogin", "POST", { email: "info-resend@example.com", sub2apiAccountId: 608, restoreState: false });
  assert.equal(informationResend.status, 202);
  const informationFailed = await waitForStatus("info-resend@example.com", (value) => value.operation?.updateStatus === "failed");
  assert.equal(informationFailed.status, "completed");
  assert.equal(informationFailed.operation.restoreState, false);
  assert.equal(informationFailed.operation.phase, "failed");
  const informationAttempt = informationFailed.attempt;
  const informationOperationId = informationFailed.operation.id;

  // A failed remote cleanup survives restart and later retries only the remote update.
  await createCompleted("resend@example.com");
  failClearOnce.add(303);
  const resend = await api("/api/sub2api/relogin", "POST", { email: "resend@example.com", sub2apiAccountId: 303 });
  assert.equal(resend.status, 202);
  const failed = await waitForStatus("resend@example.com", (value) => value.operation?.updateStatus === "failed");
  assert.equal(failed.status, "completed");
  assert.equal(failed.operation.phase, "failed");
  assert.match(failed.operation.error, /HTTP 500/);
  const attempt = failed.attempt;
  const operationId = failed.operation.id;
  await stopConsole();
  await startConsole();
  const restored = (await status("resend@example.com")).body;
  assert.equal(restored.operation.id, operationId);
  assert.equal(restored.operation.phase, "failed");
  assert.equal(restored.operation.updateStatus, "failed");
  assert.equal(restored.operation.restoreState, true);
  const informationRestored = (await status("info-resend@example.com")).body;
  assert.equal(informationRestored.operation.id, informationOperationId);
  assert.equal(informationRestored.operation.restoreState, false);
  assert.equal(informationRestored.operation.updateStatus, "failed");
  requests.length = 0;
  const enabled = await api("/api/sub2api/monitor", "POST", { enabled: true, config });
  assert.equal(enabled.status, 200);
  const checked = await api("/api/sub2api/monitor/check", "POST", {});
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  const resent = await waitForStatus("resend@example.com", (value) => value.operation?.updateStatus === "succeeded");
  assert.equal(resent.attempt, attempt, "pending remote resend must not rerun login");
  assert.equal(resent.operation.id, operationId);
  assert.equal(resent.operation.sub2apiAccountId, 303);
  assert.equal(requests.some((request) => request.method === "PUT" && request.pathname === "/api/v1/admin/accounts/303"), false);
  assert.equal(requests.some((request) => request.pathname === "/api/v1/admin/accounts/303"), false);
  assert.equal(requests.filter((request) => request.pathname === "/api/v1/admin/accounts/303/apply-oauth-credentials").length, 1);
  const informationResent = await waitForStatus("info-resend@example.com", (value) => value.operation?.updateStatus === "succeeded");
  assert.equal(informationResent.attempt, informationAttempt, "information resend must not rerun login");
  assert.equal(informationResent.operation.id, informationOperationId);
  assert.equal(informationResent.operation.restoreState, false);
  assert.equal(informationResent.operation.sub2apiAccountId, 608);
  const informationRequests = requests.filter((request) => request.pathname.startsWith("/api/v1/admin/accounts/608"));
  assert.deepEqual(informationRequests.map((request) => [request.method, request.pathname]), [
    ["GET", "/api/v1/admin/accounts/608"],
    ["PUT", "/api/v1/admin/accounts/608"],
  ]);
  assert.equal(remoteAccounts.get(608).status, "error");
  assert.equal(remoteAccounts.get(608).schedulable, false);
  assert.equal(remoteAccounts.get(608).error_message, "original remote error");
  assert.equal(remoteAccounts.get(608).credentials.custom_credential, "preserve-credential");
  assert.deepEqual(remoteAccounts.get(608).extra, { custom_setting: "preserve-me", codex_fingerprint_mode: "full" });
  await testProxyPool();
  await testProxyFallback(config);
  console.log("console sub2api relogin tests passed");
} catch (error) {
  error.message = `${error.message}\nConsole output:\n${logs}`;
  throw error;
} finally {
  releaseApply?.();
  await stopConsole();
  sub2api.closeAllConnections();
  await new Promise((resolve) => sub2api.close(resolve));
  await fs.rm(outputRoot, { recursive: true, force: true });
}

async function startConsole(monitorIntervalMs = 3_600_000) {
  child = spawn(process.execPath, [
    "--import", path.join(projectRoot, "test", "mock-proxy-pool-preload.mjs"),
    path.join(projectRoot, "src", "console-server.mjs"),
    "--host", "127.0.0.1", "--port", String(port),
    "--console-password", "integration-console-password",
  ], {
    cwd: projectRoot,
    env: {
      ...process.env,
      ONBOARDING_OUTPUT_ROOT: outputRoot,
      ONBOARDING_PROTOCOL_SCRIPT: protocolPath,
      TOSUB2_MAC_CREDENTIAL_ROOT: path.join(outputRoot, "test-mac-credentials"),
      TOSUB2_TLS_PROFILE: "chrome142",
      SUB2API_MONITOR_INTERVAL_MS: String(monitorIntervalMs),
      SUB2API_AUTO_REPAIR_COOLDOWN_MS: "0",
      INPUT_WAIT_TIMEOUT_MS: "10000",
      PROXY_CONNECTION_RETRY_BASE_MS: "1",
      TOSUB2_PROXY_TEST_CONTROL: proxyCheckControlPath,
      TOSUB2_PROXY_TEST_TRACE: proxyCheckTracePath,
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (value) => { logs = `${logs}${value}`.slice(-20_000); });
  child.stderr.on("data", (value) => { logs = `${logs}${value}`.slice(-20_000); });
  childExit = new Promise((resolve) => child.once("exit", resolve));
  await waitFor(async () => {
    if (child.exitCode !== null) throw new Error(`console exited with code ${child.exitCode}`);
    try { return (await fetch(`${baseUrl}/api/bootstrap`)).ok; } catch { return false; }
  });
  apiKey = JSON.parse(await fs.readFile(path.join(outputRoot, "console-api-key.json"), "utf8")).apiKey;
}

async function stopConsole() {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await Promise.race([childExit, delay(2_000)]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await childExit;
  }
}

async function api(endpoint, method = "GET", body, bearer = false) {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    method,
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${apiKey}` } : { "x-api-key": apiKey }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5_000),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

function status(email, bearer = false) {
  return api(`/api/sub2api/relogin/status?email=${encodeURIComponent(email)}`, "GET", undefined, bearer);
}

async function testProxyPool() {
  const healthy = "socks5h://pool-user:pool-secret@pool-good.example:5000";
  const other = "http://pool-other.example:8080/";
  const unhealthy = "socks5h://pool-bad.example:5000";
  await fs.writeFile(proxyCheckControlPath, JSON.stringify({ "pool-good.example": { delayMs: 100 }, "pool-other.example": { delayMs: 100 }, "pool-bad.example": { fail: true } }));
  const invalid = await api("/api/settings", "POST", { accountProxies: [{ proxyUrl: "not-a-url" }] });
  assert.equal(invalid.status, 400);
  const saved = await api("/api/settings", "POST", { accountProxies: [{ proxyUrl: healthy }, { proxyUrl: other }, { proxyUrl: unhealthy, status: "available" }] });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.accountProxies.length, 3);
  assert.equal(new Set(saved.body.accountProxies.map((item) => item.id)).size, 3);
  await waitFor(async () => (await api("/api/settings")).body.accountProxies.every((item) => item.checkedAt && !item.checking));
  const checked = (await api("/api/settings")).body.accountProxies;
  assert.deepEqual(checked.map((item) => item.status), ["available", "available", "unavailable"]);
  assert.equal(checked[0].exitIp, "203.0.113.25");
  assert.equal(checked[0].exitLoc, "SG");
  assert.equal(checked[0].exitColo, "SIN");
  assert.ok(checked[2].error);
  const trace = (await fs.readFile(proxyCheckTracePath, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(trace.every((item) => item.profile === "chrome142" && item.solver === true), "pool checks must use the active TLS profile and Cloudflare solver");
  let running = 0;
  let concurrent = 0;
  for (const event of trace) {
    running += event.event === "start" ? 1 : -1;
    concurrent = Math.max(concurrent, running);
  }
  assert.ok(concurrent >= 2, "new proxy entries must be checked concurrently");

  // Default assignment draws from available entries, while an existing binding survives defaults.
  const allocated = await api("/api/jobs", "POST", { email: "proxy-fallback-allocated@example.com", password: "integration-secret-password", registerOnly: true });
  assert.equal(allocated.status, 201, JSON.stringify(allocated.body));
  const allocatedOutput = path.join(outputRoot, allocated.body.job.id, "sub2api-import-oauth.json");
  await fs.writeFile(`${allocatedOutput}.proxy-fallback-control.json`, JSON.stringify({ failSaved: false }));
  const started = await api(`/api/jobs/${allocated.body.job.id}/relogin`, "POST", {});
  assert.equal(started.status, 200, JSON.stringify(started.body));
  await waitForStatus("proxy-fallback-allocated@example.com", (value) => value.status === "completed");
  const allocatedAttempts = (await fs.readFile(`${allocatedOutput}.proxy-fallback-attempts.jsonl`, "utf8")).trim().split("\n").map(JSON.parse);
  assert.equal(allocatedAttempts.length, 1);
  assert.ok([healthy, other].includes(allocatedAttempts[0].proxy), "an unavailable pool entry must never be assigned");

  // Manual detection updates the selected entry without trusting client-supplied status.
  await fs.writeFile(proxyCheckControlPath, "{}");
  const manual = await api("/api/proxy-pool/check", "POST", { ids: [checked[2].id] });
  assert.equal(manual.status, 200, JSON.stringify(manual.body));
  assert.equal(manual.body.accountProxies[2].status, "available");
  assert.equal(manual.body.accountProxies[2].source, "manual");
  assert.equal(manual.body.accountProxies[0].checkedAt, checked[0].checkedAt);

  const persistedIds = checked.map((item) => item.id);
  await stopConsole();
  await startConsole();
  const restored = (await api("/api/settings")).body.accountProxies;
  assert.deepEqual(restored.map((item) => item.id), persistedIds);
  assert.deepEqual(restored.map((item) => item.proxyUrl), [healthy, other, unhealthy]);
  await waitFor(async () => (await api("/api/settings")).body.accountProxies.every((item) => item.checkedAt && !item.checking));

  await fs.writeFile(proxyCheckControlPath, JSON.stringify({ "pool-bad.example": { fail: true } }));
  const onlyBad = await api("/api/settings", "POST", { accountProxies: [{ proxyUrl: unhealthy }] });
  assert.equal(onlyBad.status, 200);
  await api("/api/proxy-pool/check", "POST", {});
  await waitFor(async () => (await api("/api/settings")).body.accountProxies.every((item) => item.status === "unavailable" && !item.checking));
  const noAvailable = await api("/api/jobs", "POST", { email: "pool-unavailable@example.com" });
  assert.equal(noAvailable.status, 409, JSON.stringify(noAvailable.body));
  await api("/api/settings", "POST", { accountProxies: [] });
  await fs.writeFile(proxyCheckControlPath, "{}");

  // Upgrade a saved single-proxy installation without losing its configured address.
  await stopConsole();
  const settingsPath = path.join(outputRoot, "console-settings.json");
  const legacySettings = JSON.parse(await fs.readFile(settingsPath, "utf8"));
  delete legacySettings.accountProxies;
  legacySettings.accountProxyUrl = healthy;
  await fs.writeFile(settingsPath, JSON.stringify(legacySettings));
  await startConsole();
  const migrated = (await api("/api/settings")).body.accountProxies;
  assert.equal(migrated.length, 1);
  assert.equal(migrated[0].proxyUrl, healthy);
  await waitFor(async () => (await api("/api/settings")).body.accountProxies[0].status === "available");
  await api("/api/settings", "POST", { accountProxies: [] });
}

async function testProxyFallback(config) {
  const savedProxy = "socks5h://saved-user:saved-secret@saved-proxy.example:5000";
  const currentProxy = "socks5h://current-user:current-secret@current-proxy.example:5000";
  let nextAccountId = 700;
  await api("/api/sub2api/monitor", "POST", { enabled: false, config });

  async function setGlobalProxy(accountProxyUrl) {
    const result = await api("/api/settings", "POST", { accountProxies: accountProxyUrl ? [{ proxyUrl: accountProxyUrl }] : [] });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    if (accountProxyUrl) await waitFor(async () => (await api("/api/settings")).body.accountProxies.every((item) => item.status === "available" && !item.checking));
  }

  async function prepare(name, control = {}, proxyUrl = savedProxy) {
    const email = `proxy-fallback-${name}@example.com`;
    const job = await createCompleted(email, { proxyUrl });
    const outputPath = path.join(outputRoot, job.id, "sub2api-import-oauth.json");
    const controlPath = `${outputPath}.proxy-fallback-control.json`;
    const tracePath = `${outputPath}.proxy-fallback-attempts.jsonl`;
    await fs.writeFile(controlPath, JSON.stringify(control));
    const id = ++nextAccountId;
    remoteAccounts.set(id, {
      id, name: `oauth---${email}`, platform: "openai", type: "oauth",
      created_at: new Date().toISOString(), status: "error", schedulable: false,
      credentials: { email }, extra: {}, group_ids: [777],
    });
    return { email, job, id, controlPath, tracePath };
  }

  async function attempts(account) {
    return (await fs.readFile(account.tracePath, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse);
  }

  async function relogin(account, succeeds) {
    const result = await api("/api/sub2api/relogin", "POST", { email: account.email, sub2apiAccountId: account.id });
    assert.equal(result.status, 202, JSON.stringify(result.body));
    return waitForStatus(account.email, (value) => succeeds
      ? value.operation?.updateStatus === "succeeded"
      : value.operation?.phase === "failed");
  }

  // A fixed SOCKS5 rejection retries using B, and only the selected remote record is updated.
  const fixed = await prepare("fixed", { writeCheckpoint: true });
  await setGlobalProxy(currentProxy);
  requests.length = 0;
  await relogin(fixed, true);
  assert.deepEqual((await attempts(fixed)).map((value) => value.proxy), [...Array(4).fill(savedProxy), currentProxy]);
  assert.equal((await attempts(fixed)).at(-1).checkpointExists, false, "B must not reuse A login checkpoint");
  assert.deepEqual(requests.filter((request) => request.method === "POST").map((request) => request.pathname), [
    `/api/v1/admin/accounts/${fixed.id}/apply-oauth-credentials`,
    `/api/v1/admin/accounts/${fixed.id}/clear-error`,
    `/api/v1/admin/accounts/${fixed.id}/schedulable`,
  ]);

  // Successful B survives a service restart and is used with no global fallback configured.
  await setGlobalProxy("");
  await stopConsole();
  await startConsole();
  await fs.writeFile(fixed.tracePath, "");
  await relogin(fixed, true);
  assert.deepEqual((await attempts(fixed)).map((value) => value.proxy), [currentProxy]);

  const rotatingProxy = "socks5h://saved-user-sid-initial-t-20:saved-secret@saved-proxy.example:5000";
  const rotating = await prepare("rotating", { signal: "connection" }, rotatingProxy);
  await setGlobalProxy(currentProxy);
  await relogin(rotating, true);
  assert.deepEqual((await attempts(rotating)).map((value) => value.proxy), [...Array(20).fill(rotatingProxy), currentProxy]);

  // Retryable network failures exhaust the existing three-retry budget before changing IP.
  const retryNetwork = await prepare("network-budget", { signal: "network", writeCheckpoint: true });
  await relogin(retryNetwork, true);
  const retried = await attempts(retryNetwork);
  assert.deepEqual(retried.map((value) => value.proxy), [...Array(4).fill(savedProxy), currentProxy]);
  assert.equal(retried.at(-1).checkpointExists, false, "changing IP must discard the old IP login checkpoint");

  // A pure security challenge retains its own session budget without switching pool entries.
  const riskOnly = await prepare("risk-only", { signal: "risk" }, rotatingProxy);
  await relogin(riskOnly, false);
  assert.deepEqual((await attempts(riskOnly)).map((value) => value.proxy), Array(10).fill(rotatingProxy));

  // A failed B has a bounded retry budget and never replaces the saved A.
  const bothFail = await prepare("both-fail", { failCurrent: true });
  await relogin(bothFail, false);
  const failedProxies = (await attempts(bothFail)).map((value) => value.proxy);
  assert.deepEqual(failedProxies, [...Array(4).fill(savedProxy), ...Array(4).fill(currentProxy)]);
  await setGlobalProxy("");
  await stopConsole();
  await startConsole();
  await fs.writeFile(bothFail.controlPath, JSON.stringify({ failSaved: false, failCurrent: true }));
  await fs.writeFile(bothFail.tracePath, "");
  await relogin(bothFail, true);
  assert.deepEqual((await attempts(bothFail)).map((value) => value.proxy), [savedProxy]);

  // Failed or canceled candidates must not lend their cookies to the original binding after restart.
  for (const cancelCandidate of [false, true]) {
    await setGlobalProxy(currentProxy);
    const email = `proxy-fallback-checkpoint-${cancelCandidate ? "canceled" : "failed"}@example.com`;
    const registered = await api("/api/jobs", "POST", { email, password: "integration-secret-password", proxyUrl: savedProxy, registerOnly: true });
    assert.equal(registered.status, 201, JSON.stringify(registered.body));
    const job = registered.body.job;
    const outputPath = path.join(outputRoot, job.id, "sub2api-import-oauth.json");
    const controlPath = `${outputPath}.proxy-fallback-control.json`;
    const tracePath = `${outputPath}.proxy-fallback-attempts.jsonl`;
    const checkpointPath = path.join(outputRoot, job.id, "login-checkpoint.json");
    await fs.writeFile(controlPath, JSON.stringify({ signal: "network", failCurrent: true, writeCandidateCheckpoint: true, holdCandidate: cancelCandidate }));
    const started = await api(`/api/jobs/${job.id}/relogin`, "POST", {});
    assert.equal(started.status, 200, JSON.stringify(started.body));
    if (cancelCandidate) {
      await waitFor(async () => {
        try { return JSON.parse(await fs.readFile(checkpointPath, "utf8")).candidateProxy === currentProxy; } catch { return false; }
      });
      const canceled = await api(`/api/jobs/${job.id}/cancel`, "POST", {});
      assert.equal(canceled.status, 200, JSON.stringify(canceled.body));
      await waitForStatus(email, (value) => value.status === "canceled");
    } else {
      await waitForStatus(email, (value) => value.status === "failed");
      assert.equal(JSON.parse(await fs.readFile(checkpointPath, "utf8")).candidateProxy, currentProxy);
    }
    await setGlobalProxy("");
    await stopConsole();
    await startConsole();
    await fs.writeFile(controlPath, JSON.stringify({ failSaved: false, failCurrent: true }));
    await fs.writeFile(tracePath, "");
    const retriedOriginal = await api(`/api/jobs/${job.id}/retry`, "POST", {});
    assert.equal(retriedOriginal.status, 200, JSON.stringify(retriedOriginal.body));
    await waitForStatus(email, (value) => value.status === "completed");
    const afterRestart = (await fs.readFile(tracePath, "utf8")).trim().split("\n").map(JSON.parse);
    assert.deepEqual(afterRestart.map((value) => value.proxy), [savedProxy]);
    assert.equal(afterRestart[0].checkpointExists, false, "the original proxy must start without candidate cookies");
    assert.equal(afterRestart[0].resumeCheckpoint, false, "retry must not request a discarded candidate checkpoint");
  }

  for (const [name, globalProxy] of [["missing", ""], ["same", savedProxy]]) {
    const account = await prepare(name, { signal: "network" });
    await setGlobalProxy(globalProxy);
    await relogin(account, false);
    assert.deepEqual((await attempts(account)).map((value) => value.proxy), Array(4).fill(savedProxy));
  }

  // A password/business error must not trigger a proxy fallback.
  const business = await prepare("business", { businessFailure: true });
  await setGlobalProxy(currentProxy);
  await relogin(business, false);
  assert.deepEqual((await attempts(business)).map((value) => value.proxy), [savedProxy]);

  // Each candidate has an independent budget, and the original binding counts toward five IPs.
  const poolUrls = Array.from({ length: 6 }, (_, index) => `socks5h://pool-${index}.example:5000`);
  const poolSaved = await api("/api/settings", "POST", { accountProxies: poolUrls.map((proxyUrl) => ({ proxyUrl })) });
  assert.equal(poolSaved.status, 200);
  await waitFor(async () => (await api("/api/settings")).body.accountProxies.every((item) => item.status === "available" && !item.checking));
  const exhausted = await prepare("five-ip-limit", { signal: "network", failCurrent: true });
  await relogin(exhausted, false);
  const exhaustedProxies = (await attempts(exhausted)).map((value) => value.proxy);
  assert.equal(exhaustedProxies.length, 20, "five IPs allow an initial attempt and three retries each");
  assert.equal(new Set(exhaustedProxies).size, 5);
  assert.deepEqual(exhaustedProxies.slice(0, 4), Array(4).fill(savedProxy));
  for (const proxy of new Set(exhaustedProxies)) assert.equal(exhaustedProxies.filter((value) => value === proxy).length, 4);
  assert.ok(exhaustedProxies.slice(4).every((proxy) => poolUrls.includes(proxy)));
  await setGlobalProxy("");
  await stopConsole();
  await startConsole();
  await fs.writeFile(exhausted.controlPath, JSON.stringify({ failSaved: false }));
  await fs.writeFile(exhausted.tracePath, "");
  await relogin(exhausted, true);
  assert.deepEqual((await attempts(exhausted)).map((value) => value.proxy), [savedProxy], "all failed candidates must preserve the saved binding across restart");

  await setGlobalProxy(currentProxy);

  // The mock rejects both ports on saved-proxy.example, then accepts the pool proxy.
  const remoteProxy = "socks5h://remote:p%40ss@saved-proxy.example:6000";
  const remoteFallback = [...Array(4).fill(remoteProxy), ...Array(4).fill(savedProxy), currentProxy];
  async function assertRemoteProxyLog(account) {
    const { logs } = (await api(`/api/jobs/${account.job.id}/logs`)).body;
    assert.deepEqual(logs.split("\n").filter((line) => line.startsWith("[proxy] 使用代理")), [
      "[proxy] 使用代理 1/5 [Sub2API绑定] ID=2 saved-proxy.example:6000",
      "[proxy] 使用代理 2/5 [本地绑定] saved-proxy.example:5000",
      "[proxy] 使用代理 3/5 [代理池] current-proxy.example:5000",
    ]);
    assert.doesNotMatch(logs, /p@ss|p%40ss|saved-secret|current-secret|saved-user|current-user|remote:/);
  }

  // The per-row inspection button sends only the email, even with scheduled monitoring off.
  const single = await prepare("single-inspection");
  remoteAccounts.get(single.id).proxy_id = 2;
  const inspection = await api("/api/sub2api/relogin", "POST", { email: single.email, restoreState: true });
  assert.equal(inspection.status, 202, JSON.stringify(inspection.body));
  await waitForStatus(single.email, (value) => value.operation?.updateStatus === "succeeded");
  assert.deepEqual((await attempts(single)).map((value) => value.proxy), remoteFallback);
  await assertRemoteProxyLog(single);

  const newProxy = "socks5h://new-proxy.example:7000";
  const batch = await Promise.all(["batch-one", "batch-two", "new-one", "new-two"].map((name) => prepare(name)));
  await fs.writeFile(batch[1].controlPath, JSON.stringify({ writeCheckpoint: true }));
  remoteAccounts.get(batch[1].id).proxy_id = 2;
  remoteAccounts.get(batch[2].id).proxy_id = 3;
  remoteAccounts.get(batch[3].id).proxy_id = 3;
  const expected = [
    [...Array(4).fill(savedProxy), currentProxy],
    remoteFallback,
    [newProxy],
    [newProxy],
  ];
  monitorAccountIds = new Set(batch.map((account) => account.id));
  requests.length = 0;
  const enabled = await api("/api/sub2api/monitor", "POST", { enabled: true, config });
  assert.equal(enabled.status, 200);
  await waitFor(() => requests.some((request) => request.pathname === "/api/v1/admin/proxies" && request.query.page === "2"));
  const checked = await api("/api/sub2api/monitor/check", "POST", {});
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.equal(checked.body.result.started, batch.length, JSON.stringify(checked.body.result));
  for (const [index, account] of batch.entries()) {
    await waitFor(async () => remoteAccounts.get(account.id).status === "active");
    await waitForStatus(account.email, (value) => value.status === "completed" && value.attempt === 2);
    const trace = await attempts(account);
    assert.deepEqual(trace.map((value) => value.proxy), expected[index]);
    if (index === 1) {
      await assertRemoteProxyLog(account);
      assert.equal(trace[4].checkpointExists, false, "local proxy must not inherit the remote proxy checkpoint");
      assert.equal(trace[8].checkpointExists, false, "pool proxy must not inherit the local proxy checkpoint");
    }
    assert.equal(remoteAccounts.get(account.id).status, "active");
  }
  const proxyRequests = requests.filter((request) => request.pathname.startsWith("/api/v1/admin/proxies"));
  assert.deepEqual(proxyRequests.map((request) => request.query.page || request.pathname), ["1", "2", "/api/v1/admin/proxies/3"]);
  monitorAccountIds.clear();
  await api("/api/sub2api/monitor", "POST", { enabled: false, config });
  await setGlobalProxy("");

  // A successful monitor login must not persist the remote proxy as the local binding.
  await stopConsole();
  await startConsole(1_000);
  const original = batch[2];
  await fs.writeFile(original.controlPath, JSON.stringify({ failSaved: false }));
  await relogin(original, true);
  assert.deepEqual((await attempts(original)).map((value) => value.proxy), [newProxy, savedProxy]);

  // Let the scheduled monitor pick up the account without a manual check.
  await setGlobalProxy(currentProxy);
  const scheduled = await prepare("scheduled-inspection");
  remoteAccounts.get(scheduled.id).proxy_id = 2;
  monitorAccountIds.add(scheduled.id);
  await api("/api/sub2api/monitor", "POST", { enabled: true, config });
  await waitFor(() => remoteAccounts.get(scheduled.id).status === "active");
  assert.equal((await api("/api/sub2api/monitor")).body.lastResult.trigger, "scheduled");
  assert.deepEqual((await attempts(scheduled)).map((value) => value.proxy), remoteFallback);
  await assertRemoteProxyLog(scheduled);
}

async function createCompleted(email, options = {}) {
  const result = await api("/api/jobs", "POST", { email, password: "integration-secret-password", ...options });
  assert.equal(result.status, 201, JSON.stringify(result.body));
  await waitForStatus(email, (value) => value.status === "completed");
  return result.body.job;
}

async function waitForStatus(email, predicate) {
  let latest;
  await waitFor(async () => {
    const result = await status(email);
    latest = result.body;
    return result.status === 200 && predicate(result.body);
  }, () => `status not reached for ${email}: ${JSON.stringify(latest)}`);
  return latest;
}

async function waitFor(predicate, message = () => "condition timed out") {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(40);
  }
  throw new Error(message());
}

function assertSafeStatus(value) {
  const serialized = JSON.stringify(value);
  for (const secret of ["access_token", "refresh_token", "id_token", "totpSetupSecret", "totpSetupUri", "mailApiUrl", "integration-secret-password", "test-admin-key"]) {
    assert.equal(serialized.includes(secret), false, `status exposed ${secret}`);
  }
}

function send(res, statusCode, body) {
  res.writeHead(statusCode, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function findAvailablePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
