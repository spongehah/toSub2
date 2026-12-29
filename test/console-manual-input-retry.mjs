import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-manual-input-retry-"));
const port = await findAvailablePort();
const baseUrl = `http://127.0.0.1:${port}`;
let deliverRecoverCode = false;
const mailServer = http.createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/recover" && deliverRecoverCode) {
    res.end(JSON.stringify({
      messages: [{
        id: "after-resend",
        body: "Your ChatGPT verification code is 654321",
        received_at: new Date().toISOString(),
      }],
    }));
    return;
  }
  res.end(JSON.stringify({ messages: [] }));
});
await new Promise((resolve) => mailServer.listen(0, "127.0.0.1", resolve));
const mailBaseUrl = `http://127.0.0.1:${mailServer.address().port}`;
const child = spawn(process.execPath, [
  path.join(projectRoot, "src", "console-server.mjs"),
  "--host",
  "127.0.0.1",
  "--port",
  String(port),
], {
  cwd: projectRoot,
  env: {
    ...process.env,
    ONBOARDING_OUTPUT_ROOT: outputRoot,
    TOSUB2_MAC_CREDENTIAL_ROOT: path.join(outputRoot, "test-mac-credentials"),
    ONBOARDING_PROTOCOL_SCRIPT: path.join(projectRoot, "test", "mock-queue-protocol.mjs"),
    TOSUB2_TLS_PROFILE: "chrome142",
    INPUT_WAIT_TIMEOUT_MS: "1000",
    MAIL_POLL_INTERVAL_MS: "50",
    MAIL_POLL_ROUND_TIMEOUT_MS: "300",
    MAIL_POLL_TIMEOUT_MS: "700",
  },
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});

let consoleLogs = "";
child.stdout.setEncoding("utf8");
child.stderr.setEncoding("utf8");
child.stdout.on("data", (chunk) => { consoleLogs = `${consoleLogs}${chunk}`.slice(-20_000); });
child.stderr.on("data", (chunk) => { consoleLogs = `${consoleLogs}${chunk}`.slice(-20_000); });
const childExit = new Promise((resolve) => child.once("exit", resolve));

try {
  const bootstrap = await waitForJson(`${baseUrl}/api/bootstrap`);
  const headers = { "content-type": "application/json", "x-console-token": bootstrap.token };
  const response = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "manual-retry@example.com" }),
  });
  const responseBody = await response.text();
  assert.equal(response.status, 201, responseBody);
  const { job: created } = JSON.parse(responseBody);

  // The first true manual prompt safely restarts; the second one waits for the normal timeout.
  const retried = await waitForJob(headers, created.id, (job) => job.attempt === 2 && job.status === "email_otp");
  assert.equal(retried.manualInputAutoRetryCount, 1);
  const canceled = await waitForJob(headers, created.id, (job) => job.status === "canceled");
  assert.equal(canceled.attempt, 2);
  assert.match(canceled.lastError || "", /等待输入超过/);
  assert.equal(canceled.autoRepairEligible, false);
  assert.equal(canceled.autoRepairBlocked, false);
  assert.match(canceled.autoRepairEligibilityReason || "", /等待手动输入 email_otp 超时/);
  const logs = await (await fetch(`${baseUrl}/api/jobs/${created.id}/logs`, { headers })).json();
  assert.equal(countOccurrences(logs.logs, "Mock queued login started"), 2);
  assert.match(logs.logs, /首次需要手动输入 email_otp/);
  assert.match(logs.logs, /并标记为不可自动修复/);

  // 1. Auto-resend succeeds when a fresh code arrives in the second polling round.
  const recoverResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "mail-resend-recover@example.com", mailApiUrl: `${mailBaseUrl}/recover` }),
  });
  assert.equal(recoverResponse.status, 201);
  const { job: recoverCreated } = await recoverResponse.json();
  const resendDeadline = Date.now() + 10_000;
  while (Date.now() < resendDeadline) {
    const { logs: currentLogs } = await (await fetch(`${baseUrl}/api/jobs/${recoverCreated.id}/logs`, { headers })).json();
    if (String(currentLogs || "").includes("自动重发邮箱验证码（1/1）")) {
      deliverRecoverCode = true;
      break;
    }
    await delay(50);
  }
  assert.equal(deliverRecoverCode, true, "auto-resend should trigger after first round timeout");
  const recoverCompleted = await waitForJob(headers, recoverCreated.id, (job) => job.status === "completed");
  assert.equal(recoverCompleted.mailStatus, "found");
  const recoverLogs = await (await fetch(`${baseUrl}/api/jobs/${recoverCreated.id}/logs`, { headers })).json();
  assert.match(recoverLogs.logs, /自动重发邮箱验证码（1\/1）/);
  assert.match(recoverLogs.logs, /已从收码接口自动取得新验证码并提交/);

  // 2. If the second polling round still times out after resend, fail directly without manual retry.
  const failResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: "mail-resend-fail@example.com", mailApiUrl: `${mailBaseUrl}/empty` }),
  });
  assert.equal(failResponse.status, 201);
  const { job: failCreated } = await failResponse.json();
  const failedJob = await waitForJob(headers, failCreated.id, (job) => job.status === "failed");
  assert.equal(failedJob.attempt, 1);
  assert.equal(failedJob.mailStatus, "timeout");
  assert.match(failedJob.lastError || "", /重发邮箱验证码后仍未收到/);
  const failLogs = await (await fetch(`${baseUrl}/api/jobs/${failCreated.id}/logs`, { headers })).json();
  assert.match(failLogs.logs, /自动重发邮箱验证码（1\/1）/);
  assert.match(failLogs.logs, /判定任务失败/);

  // 3. Previously eligible job becomes ineligible (not blocked) after manual input timeout.
  const eligibleResponse = await fetch(`${baseUrl}/api/jobs`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      email: "eligible-timeout@example.com",
      password: "saved-test-password",
      registerOnly: true,
    }),
  });
  assert.equal(eligibleResponse.status, 201);
  const { job: eligibleCreated } = await eligibleResponse.json();
  assert.equal(eligibleCreated.autoRepairEligible, true);
  const reloginResponse = await fetch(`${baseUrl}/api/jobs/${eligibleCreated.id}/relogin`, {
    method: "POST",
    headers,
    body: "{}",
  });
  assert.equal(reloginResponse.status, 200);
  const timedOutEligible = await waitForJob(headers, eligibleCreated.id, (job) => job.status === "canceled");
  assert.equal(timedOutEligible.autoRepairEligible, false);
  assert.equal(timedOutEligible.autoRepairBlocked, false);
  assert.match(timedOutEligible.autoRepairEligibilityReason || "", /等待手动输入 email_otp 超时/);

  console.log("console manual input retry tests passed");
} catch (error) {
  error.message = `${error.message}\nConsole output:\n${consoleLogs}`;
  throw error;
} finally {
  if (child.exitCode === null) child.kill("SIGKILL");
  await Promise.race([childExit, delay(2_000)]);
  await new Promise((resolve) => mailServer.close(resolve));
  await fs.rm(outputRoot, { recursive: true, force: true });
}

async function waitForJson(url) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`console exited before startup with code ${child.exitCode}`);
    try {
      const response = await fetch(url);
      if (response.ok) return await response.json();
    } catch {}
    await delay(100);
  }
  throw new Error(`console did not start at ${url}`);
}

async function waitForJob(headers, jobId, predicate) {
  const deadline = Date.now() + 10_000;
  let lastJob = null;
  while (Date.now() < deadline) {
    const response = await fetch(`${baseUrl}/api/jobs`, { headers });
    const page = await response.json();
    const job = page.jobs.find((item) => item.id === jobId);
    if (job) {
      lastJob = job;
      if (predicate(job)) return job;
    }
    await delay(50);
  }
  let jobLogs = "";
  try {
    const logsData = await (await fetch(`${baseUrl}/api/jobs/${jobId}/logs`, { headers })).json();
    jobLogs = logsData.logs || "";
  } catch {}
  throw new Error(
    `job ${jobId} did not reach the expected state; last=${JSON.stringify(lastJob)}\nJob logs:\n${jobLogs}`,
  );
}

async function findAvailablePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port: availablePort } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return availablePort;
}

function countOccurrences(text, needle) {
  return String(text).split(needle).length - 1;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
