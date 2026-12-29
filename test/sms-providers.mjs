import assert from "node:assert/strict";

import { createSmsProvider, publicSmsProviderDefinitions } from "../src/sms-providers.mjs";
import { createSmsBowerClient, SmsBowerError } from "../src/smsbower.mjs";
import { createCustomSmsClient, parseCustomSmsEntries } from "../src/custom-sms.mjs";
import {
  extractMailboxOtpCandidates,
  fetchMailboxOtpCandidates,
  filterMailboxOtpCandidatesByRequestTime,
} from "../src/mail-otp.mjs";

const requests = [];
let smsChecks = 0;
const fetchImpl = async (url) => {
  const requestUrl = new URL(url);
  requests.push(requestUrl);
  const action = requestUrl.searchParams.get("action");
  let body;
  if (action === "getNumber") body = "ACCESS_NUMBER:activation-1:60123456789";
  else if (action === "getStatus") body = ++smsChecks === 1 ? "STATUS_WAIT_CODE" : "STATUS_OK:OpenAI code 654321";
  else if (action === "getPrices") body = JSON.stringify({
    12: { dr: { cost: 0.004, count: 366063 } },
    1001: { dr: { cost: 0.42, count: 12 } },
    7: { dr: { cost: 0.18, count: 8 } },
    0: { dr: { cost: 0.08, count: 0 } },
  });
  else if (action === "getCountries") body = JSON.stringify({ data: [
    { id: 12, rus: "США (виртуальные)", eng: "United States (virtual)", chn: "美国（虚拟号码）" },
    { id: 1001, rus: "Япония", eng: "Japan", chn: "日本" },
    { id: 7, rus: "Малайзия", eng: "Malaysia", chn: "马来西亚" },
    { id: 0, rus: "Unavailable", eng: "Unavailable", chn: "无库存" },
  ] });
  else if (action === "setStatus") {
    body = {
      "1": "ACCESS_READY",
      "6": "ACCESS_ACTIVATION",
      "8": "ACCESS_CANCEL",
    }[requestUrl.searchParams.get("status")];
  }
  return new Response(body || "BAD_ACTION", { status: 200 });
};

const client = createSmsBowerClient({ apiKey: "test-api-key", fetchImpl });
const order = await client.getNumber("dr", "1001", "0.42");
assert.deepEqual(order, { requestId: "activation-1", number: "+60123456789" });
assert.equal((await client.getSms(order.requestId)).status, "waiting");
assert.deepEqual(await client.getSms(order.requestId), { status: "received", code: "654321" });
assert.equal(await client.markReady(order.requestId), true);
assert.equal(await client.complete(order.requestId), true);
assert.equal(await client.release(order.requestId), true);
assert.equal(requests[0].searchParams.get("api_key"), "test-api-key");
assert.equal(requests[0].searchParams.get("service"), "dr");
assert.equal(requests[0].searchParams.get("country"), "1001");
assert.equal(requests[0].searchParams.get("maxPrice"), "0.42");
assert.deepEqual(await client.getPriceOptions("dr"), [
  { country: "12", title: "美国（虚拟号码）", iso: "", prefix: "", price: 0.004, count: 366063 },
  { country: "7", title: "马来西亚", iso: "", prefix: "", price: 0.18, count: 8 },
  { country: "1001", title: "日本", iso: "", prefix: "", price: 0.42, count: 12 },
]);

const badClient = createSmsBowerClient({
  apiKey: "test-api-key",
  fetchImpl: async () => new Response("NO_NUMBERS", { status: 200 }),
});
await assert.rejects(() => badClient.getNumber("dr", "1001"), /暂无可用号码/);
await assert.rejects(
  () => createSmsBowerClient({
    apiKey: "test-api-key",
    fetchImpl: async () => new Response("STATUS_OK:order 123456789", { status: 200 }),
  }).getSms("activation-2"),
  (error) => error instanceof SmsBowerError && error.terminal && /没有找到独立的 6 位/.test(error.message),
);

const definitions = publicSmsProviderDefinitions();
assert.deepEqual(definitions.map((provider) => provider.id), ["luban", "smsbower", "custom"]);
const provider = createSmsProvider("smsbower", {
  apiKey: "test-api-key",
  service: "dr",
  country: "1001",
  maxPrice: "0.42",
  countryLabel: "日本",
}, { fetchImpl });
assert.equal(provider.name, "SMSBower");
assert.equal(provider.serviceLabel, "日本");
assert.deepEqual(await provider.getNumber(), { requestId: "activation-1", number: "+60123456789" });
assert.equal((await provider.listNumberOptions())[0].country, "12");
assert.throws(() => createSmsProvider("smsbower", { apiKey: "short", service: "dr", country: "1001" }), /API Key/);
assert.deepEqual(parseCustomSmsEntries([
  "+8613711111111----https://sms.example/first",
  "+8613822222222----https://sms.example/second",
  "+8613711111111----https://sms.example/updated",
].join("\n")), [
  { phone: "+8613711111111", apiUrl: "https://sms.example/updated" },
  { phone: "+8613822222222", apiUrl: "https://sms.example/second" },
]);
assert.throws(() => parseCustomSmsEntries("8613711111111----https://sms.example/code"), /E\.164/);
assert.throws(() => parseCustomSmsEntries("+8613711111111----ftp://sms.example/code"), /HTTP 或 HTTPS/);

let customInboxChecks = 0;
const customFetch = async () => {
  customInboxChecks += 1;
  return new Response(JSON.stringify({ messages: customInboxChecks === 1
    ? [{ id: "old-message", text: "OpenAI code\n111111\n" }]
    : [
        { id: "new-message", text: "OpenAI code\n654321\n" },
        { id: "old-message", text: "OpenAI code\n111111\n" },
      ] }), { status: 200 });
};
const customClient = createCustomSmsClient({
  entries: [
    "+8613711111111----https://sms.example/first",
    "+8613822222222----https://sms.example/second",
  ].join("\n"),
  fetchImpl: customFetch,
  acquireEntry: (entries) => entries[1],
});
assert.equal(customClient.entryCount, 2);
const customOrder = await customClient.getNumber();
assert.equal(customOrder.number, "+8613822222222");
assert.deepEqual(await customClient.getSms(customOrder.requestId), { status: "received", code: "654321" });
assert.equal(await customClient.release(customOrder.requestId), true);

let customJsonChecks = 0;
const customJsonClient = createCustomSmsClient({
  entries: "+8613912345678----https://sms.example/json-code",
  fetchImpl: async () => {
    customJsonChecks += 1;
    return new Response(JSON.stringify({
      code: 1,
      msg: "ok",
      data: {
        code: "您的验证代码是：766448",
        code_time: customJsonChecks === 1 ? "2026-08-17 23:30:00" : "2026-08-17 23:37:03",
        expired_date: "2026-08-25 00:00:00",
      },
    }), { status: 200 });
  },
});
const customJsonOrder = await customJsonClient.getNumber();
assert.deepEqual(await customJsonClient.getSms(customJsonOrder.requestId), { status: "received", code: "766448" });

const mailboxCandidates = extractMailboxOtpCandidates(JSON.stringify({
  data: [
    {
      id: "8662a68c-8d5e-4b94-9508-e6c3f676715c",
      subject: "New sign-in to your OpenAI account",
      body_text: "New sign-in details for your OpenAI account.",
      received_at: "2026-08-21T07:03:20.48048Z",
    },
    {
      id: "233381cc-38cd-49c0-bac5-490580bb9125",
      subject: "Your temporary ChatGPT login code",
      body_text: "Enter this temporary verification code to continue: 866483",
      received_at: "2026-08-21T07:03:13.197752Z",
    },
    {
      id: "4b38e61d-7c5f-4988-8e9b-80a1f1ebb7b8",
      subject: "Your temporary OpenAI verification code",
      body_text: "Enter this temporary verification code to continue: 606195",
      received_at: "2026-08-20T23:56:22.341347Z",
    },
  ],
  page: 1,
  size: 20,
  total: 3,
}));
assert.deepEqual(mailboxCandidates.map(({ code }) => code), ["866483", "606195"]);
assert.ok(mailboxCandidates[0].receivedAt > mailboxCandidates[1].receivedAt);
assert.deepEqual(
  filterMailboxOtpCandidatesByRequestTime(mailboxCandidates, Date.parse("2026-08-21T07:03:00Z"))
    .map(({ code }) => code),
  ["866483"],
);
assert.deepEqual(
  filterMailboxOtpCandidatesByRequestTime(mailboxCandidates, Date.parse("2026-08-21T07:04:00Z")),
  [],
);

let mailboxRequestOptions;
const configuredMailboxCandidates = await fetchMailboxOtpCandidates("https://mail.example/messages", {
  request: {
    method: "POST",
    headers: {
      authorization: "Bearer test-mail-token",
      referer: "https://mail.example/private/inbox",
      "content-type": "application/json",
    },
    body: "mailbox_id%3Daccount-specific-id%26page%3D1",
  },
  fetchImpl: async (_url, options) => {
    mailboxRequestOptions = options;
    return new Response(JSON.stringify({ data: [{
      id: "new-message",
      body_text: "Your ChatGPT verification code is 752941",
      received_at: "2026-08-21T08:00:00Z",
    }] }), { status: 200 });
  },
});
assert.equal(mailboxRequestOptions.method, "POST");
assert.equal(mailboxRequestOptions.headers.get("authorization"), "Bearer test-mail-token");
assert.equal(mailboxRequestOptions.headers.get("referer"), "https://mail.example/private/inbox");
assert.equal(mailboxRequestOptions.headers.get("content-type"), "application/json");
assert.equal(
  mailboxRequestOptions.body,
  "mailbox_id%3Daccount-specific-id%26page%3D1",
);
assert.equal(configuredMailboxCandidates[0].code, "752941");

// 1. Verify data:text/...;base64 Data URI decoding and email-address 6-digit exclusion.
const dataUriHtml = Buffer.from(
  "<p>Account furmanheritage640792@outlook.com: Enter this temporary verification code to continue: 578669.</p>",
  "utf8",
).toString("base64");
const dataUriCandidates = extractMailboxOtpCandidates(JSON.stringify({
  email: "furmanheritage640792@outlook.com",
  message: {
    id: 590972,
    subject: "Your temporary ChatGPT login code",
    received_at: "2026-12-29T19:14:55+08:00",
    body: `data:text/html;charset=utf-8;base64,${dataUriHtml}`,
  },
}));
assert.deepEqual(dataUriCandidates.map(({ code }) => code), ["578669"]);

// 2. Verify dynamic HTML inbox follow-up (/message/<id>/... + /json/ timezone normalization + 5-item cap).
const swyelFetchedUrls = [];
const swyelHtml = [
  "<!doctype html><html><body>",
  "<div class=\"muted\">接口：将网址中的 <span class=\"mono\">messages</span> 改为 <span class=\"mono\">json</span>，可获取最新邮件的 JSON。</div>",
  "<div class=\"list\" id=\"message-list\">",
  "<a class=\"item active\" href=\"#mail-590995\" data-id=\"590995\"><div class=\"subject\">New sign-in to your OpenAI account</div></a>",
  "<a class=\"item\" href=\"#mail-590972\" data-id=\"590972\"><div class=\"subject\">Your temporary ChatGPT login code</div></a>",
  "<a class=\"item\" href=\"#mail-590429\" data-id=\"590429\"><div class=\"subject\">Old code 1</div></a>",
  "<a class=\"item\" href=\"#mail-590311\" data-id=\"590311\"><div class=\"subject\">Old code 2</div></a>",
  "<a class=\"item\" href=\"#mail-590144\" data-id=\"590144\"><div class=\"subject\">Old code 3</div></a>",
  "<a class=\"item\" href=\"#mail-590054\" data-id=\"590054\"><div class=\"subject\">Should be capped at 5</div></a>",
  "</div>",
  "<script>var detailBase='/message/';var detailSuffix='/tok/furmanheritage640792@outlook.com';</script>",
  "</body></html>",
].join("");
const swyelCandidates = await fetchMailboxOtpCandidates(
  "https://mail.example/messages/tok/furmanheritage640792@outlook.com",
  {
    fetchImpl: async (targetUrl) => {
      swyelFetchedUrls.push(String(targetUrl));
      if (targetUrl === "https://mail.example/messages/tok/furmanheritage640792@outlook.com") {
        return new Response(swyelHtml, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } });
      }
      if (targetUrl === "https://mail.example/json/tok/furmanheritage640792@outlook.com") {
        return new Response(JSON.stringify({
          email: "furmanheritage640792@outlook.com",
          has_message: true,
          message: {
            id: 590995,
            subject: "New sign-in to your OpenAI account",
            received_at: "2026-12-29T19:15:59+08:00",
            body: "New sign-in details for your OpenAI account.",
          },
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (targetUrl === "https://mail.example/message/590995/tok/furmanheritage640792@outlook.com") {
        return new Response(JSON.stringify({
          subject: "New sign-in to your OpenAI account",
          receivedAt: "2026-12-29 19:15:59",
          body: "New sign-in details for your OpenAI account.",
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (targetUrl === "https://mail.example/message/590972/tok/furmanheritage640792@outlook.com") {
        return new Response(JSON.stringify({
          subject: "Your temporary ChatGPT login code",
          receivedAt: "2026-12-29 19:14:55",
          body: `data:text/html;charset=utf-8;base64,${dataUriHtml}`,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(JSON.stringify({ subject: "Other", receivedAt: "2026-12-29 18:00:00", body: "No code" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  },
);
assert.equal(swyelCandidates.length, 1);
assert.equal(swyelCandidates[0].code, "578669");
assert.equal(swyelCandidates[0].receivedAt, Date.parse("2026-12-29T19:14:55+08:00"));
assert.ok(!swyelFetchedUrls.some((url) => url.includes("/message/590054/")));

// 3. Verify same-origin guard prevents cross-origin detail fetches.
const crossOriginFetchedUrls = [];
const crossOriginCandidates = await fetchMailboxOtpCandidates(
  "https://mail.example/messages/tok/user@example.com",
  {
    fetchImpl: async (targetUrl) => {
      crossOriginFetchedUrls.push(String(targetUrl));
      return new Response(
        '<!doctype html><html><body><a class="item" data-id="1">Mail</a><script>var detailBase="https://evil.example/message/";var detailSuffix="/tok";</script></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      );
    },
  },
);
assert.deepEqual(crossOriginCandidates, []);
assert.deepEqual(crossOriginFetchedUrls, ["https://mail.example/messages/tok/user@example.com"]);

assert.throws(() => createSmsProvider("unknown", {}), /受支持/);

console.log("sms provider tests passed");
