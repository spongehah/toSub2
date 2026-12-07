import fs from "node:fs/promises";
import { TlsFingerprintTransport } from "../src/tls-transport.mjs";

const originalSend = TlsFingerprintTransport.prototype.send;

// Exercise the real proxy-check flow without contacting external proxy or exit services.
TlsFingerprintTransport.prototype.send = async function (message) {
  if (message.operation === "configure") {
    this.mockPoolProxy = message.proxy && new URL(message.proxy).hostname.endsWith(".example") ? message.proxy : null;
    if (this.mockPoolProxy) return { profile: message.impersonate };
  }
  if (!this.mockPoolProxy || message.operation !== "request") return originalSend.call(this, message);
  const hostname = new URL(this.mockPoolProxy).hostname;
  const control = process.env.TOSUB2_PROXY_TEST_CONTROL
    ? JSON.parse(await fs.readFile(process.env.TOSUB2_PROXY_TEST_CONTROL, "utf8"))
    : {};
  const settings = control[hostname] || {};
  const tracePath = process.env.TOSUB2_PROXY_TEST_TRACE;
  const record = async (event) => {
    if (tracePath) await fs.appendFile(tracePath, `${JSON.stringify({ event, hostname, url: message.url, profile: this.profile, solver: this.cloudflareSolver, at: Date.now() })}\n`);
  };
  await record("start");
  await new Promise((resolve) => setTimeout(resolve, settings.delayMs ?? 15));
  await record("end");
  if (settings.fail) throw new Error("ProxyError: simulated unavailable proxy");
  const isTrace = message.url.endsWith("/cdn-cgi/trace");
  const body = isTrace ? `ip=${settings.ip || "203.0.113.25"}\nloc=SG\ncolo=SIN\n` : "mock successful response";
  return { status: 200, headers: [], body: Buffer.from(body).toString("base64") };
};
