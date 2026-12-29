#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const argValue = (flag) => {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : "";
};

const email = argValue("--email") || "unknown@example.invalid";
const sub2apiOut = argValue("--sub2api-out");
console.log(`[1/5] Mock queued login started for ${email}`);
console.log("Email OTP (r=resend, q=quit):");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
await new Promise((resolve) => {
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    rl.close();
    process.stdin.destroy();
    resolve();
  };
  const timer = setTimeout(finish, 60_000);
  process.once("SIGTERM", finish);
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (trimmed.toLowerCase() === "r") {
      console.log(`[email-otp-requested-at] ${new Date().toISOString()}`);
      console.log("[ok] Resend request accepted. Check inbox and spam folder.");
      console.log("Email OTP (r=resend, q=quit):");
      return;
    }
    if (/^\d{6}$/.test(trimmed)) {
      if (sub2apiOut) {
        fs.mkdirSync(path.dirname(sub2apiOut), { recursive: true });
        fs.writeFileSync(sub2apiOut, `${JSON.stringify({
          type: "sub2api-data",
          version: 1,
          accounts: [{ name: email, platform: "openai", type: "oauth", credentials: { email, access_token: "mock", refresh_token: "mock" } }],
        }, null, 2)}\n`);
        console.log(`[ok] Saved sub2api import: ${sub2apiOut}`);
      }
      finish();
    }
  });
});
