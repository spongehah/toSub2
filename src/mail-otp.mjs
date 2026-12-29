import crypto from "node:crypto";

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HTML_DETAIL_FETCHES = 5;
const OTP_PATTERN = /(?:^|\D)(\d{6})(?!\d)/g;
const CONTENT_KEY_PATTERN = /(?:body|content|text|html|message|subject|snippet|preview|payload|data|mail)/i;
const EMAIL_ADDRESS_KEY_PATTERN = /^(?:e?_?mail(?:_?address)?|from(?:_?address)?|to(?:_?address)?|sender|recipient)$/i;
const CODE_KEY_PATTERN = /(?:code|otp|verification|verify|验证码|校验码)/i;
const CODE_CONTEXT_PATTERN = /(?:openai|chatgpt|verification|verify|security\s*code|one[- ]time|\botp\b|验证码|校验码|一次性)/i;
const MESSAGE_ID_KEY_PATTERN = /^(?:id|uid|uuid|message_?id|mail_?id|email_?id)$/i;
const MESSAGE_TIME_KEY_PATTERN = /(?:created|received|delivered|sent|arrival|timestamp|date|time|updated)(?:_?at|_?on|_?time)?$/i;
const TEXT_TIME_PATTERN = /\b(20\d{2}[-\/.]\d{1,2}[-\/.]\d{1,2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:\s?(?:Z|[+-]\d{2}:?\d{2}))?)\b/g;
const DATA_URI_BASE64_PATTERN = /^data:(?:(?:text\/|application\/(?:json|xml|xhtml\+xml))[^,]*)?;base64,([A-Za-z0-9+/=]+)$/i;
const HTML_DOCUMENT_PATTERN = /<(?:!doctype\s+html|html|head|body)\b/i;
const TIMEZONE_SUFFIX_PATTERN = /([Zz]|[+-]\d{2}:?\d{2})$/;
const NAIVE_DATETIME_PATTERN = /^\d{4}[-\/.]\d{1,2}[-\/.]\d{1,2}[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;

export function validateMailApiUrl(value) {
  try {
    const parsed = new URL(String(value || "").trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export async function fetchMailboxOtpCandidates(url, options = {}) {
  if (!validateMailApiUrl(url)) throw new Error("收码接口必须是有效的 HTTP 或 HTTPS 地址");

  const fetchImpl = options.fetchImpl || fetch;
  const request = options.request && typeof options.request === "object" ? options.request : {};
  const method = String(request.method || "GET").toUpperCase();
  const requestBody = method === "POST" ? String(request.body || "") : "";
  const headers = new Headers({
    accept: "application/json, text/plain, text/html, */*",
    "user-agent": "Mozilla/5.0 ChatGPT-Onboarding-Console/1.0",
  });
  Object.entries(request.headers || {}).forEach(([name, value]) => headers.set(name, String(value)));
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs || DEFAULT_TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(url, {
      method,
      headers,
      ...(method === "POST" && requestBody ? { body: requestBody } : {}),
      redirect: "follow",
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`收码接口返回 HTTP ${response.status}`);
    const raw = await readLimitedText(response, MAX_RESPONSE_BYTES);
    // 1. Follow dynamic HTML mailbox JSON endpoints when a GET response returns an HTML inbox page.
    if (method === "GET" && isHtmlResponse(response, raw)) {
      const discovered = discoverDynamicHtmlInboxEndpoints(raw, response.url || url);
      if (discovered.detailTargets.length > 0 || discovered.jsonUrl) {
        const dynamicRaw = await fetchDynamicHtmlInboxPayload(discovered, { fetchImpl, headers, signal: controller.signal });
        if (dynamicRaw !== null) return extractMailboxOtpCandidates(dynamicRaw);
      }
    }
    return extractMailboxOtpCandidates(raw);
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("收码接口请求超时");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function filterMailboxOtpCandidatesByRequestTime(candidates, requestedAt) {
  const cutoff = Number(requestedAt);
  if (!Number.isFinite(cutoff) || cutoff <= 0) return candidates;
  return candidates.filter((candidate) => !candidate.receivedAt || candidate.receivedAt >= cutoff);
}

export function extractMailboxOtpCandidates(raw) {
  const input = String(raw || "");
  let sources;

  try {
    sources = [];
    collectTextSources(JSON.parse(input), "$", sources, new WeakSet(), {});
  } catch {
    sources = [{ path: "$raw", text: input, messageId: null, receivedAt: null }];
  }

  const candidates = new Map();
  sources.forEach((source, sourceIndex) => {
    const fieldName = source.path.match(/\.([^.[\]]+)$/)?.[1] || source.path;
    if (MESSAGE_ID_KEY_PATTERN.test(fieldName)) return;
    for (const variant of textVariants(source.text)) {
      const normalized = normalizeText(variant);
      OTP_PATTERN.lastIndex = 0;
      let match;
      while ((match = OTP_PATTERN.exec(normalized))) {
        const code = match[1];
        const codeStart = match.index + match[0].length - code.length;
        // 2. Skip 6-digit substrings embedded inside email addresses (e.g. user640792@outlook.com).
        if (isInsideEmailAddress(normalized, codeStart, codeStart + code.length)) continue;
        const start = Math.max(0, match.index - 120);
        const end = Math.min(normalized.length, match.index + match[0].length + 120);
        const context = normalized.slice(start, end);
        let score = 0;
        if (CODE_CONTEXT_PATTERN.test(context)) score += 40;
        if (CODE_KEY_PATTERN.test(fieldName)) score += 40;
        if (CONTENT_KEY_PATTERN.test(fieldName) && !EMAIL_ADDRESS_KEY_PATTERN.test(fieldName)) score += 12;
        if (normalized.trim() === code) score += 30;
        if (score <= 0) continue;
        if (normalized.length <= 500) score += 4;
        score -= Math.min(sourceIndex, 20) * 0.01;

        const nearbyTime = findNearestTimestamp(normalized, match.index);
        const receivedAt = source.receivedAt || nearbyTime?.timestamp || null;
        const messageIdentity = source.messageId
          ? `id:${source.messageId}|time:${receivedAt || "unknown"}`
          : receivedAt
            ? `time:${receivedAt}`
            : `context:${fingerprint(context)}`;
        const key = fingerprint(`${code}|${messageIdentity}`);
        const existing = candidates.get(key);
        if (!existing || score > existing.score) {
          candidates.set(key, { code, score, key, receivedAt, path: source.path });
        }
      }
    }
  });

  return [...candidates.values()]
    .sort((a, b) => {
      if (a.receivedAt && b.receivedAt && a.receivedAt !== b.receivedAt) return b.receivedAt - a.receivedAt;
      if (Boolean(a.receivedAt) !== Boolean(b.receivedAt)) return b.receivedAt ? 1 : -1;
      return b.score - a.score;
    })
    .map(({ code, score, key, receivedAt }) => ({ code, score, key, receivedAt }));
}

function collectTextSources(value, currentPath, output, seen, inheritedMetadata) {
  if (typeof value === "string") {
    output.push({ path: currentPath, text: value, ...inheritedMetadata });
    return;
  }
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100000 &&
    value <= 999999 &&
    CODE_KEY_PATTERN.test(currentPath)
  ) {
    output.push({ path: currentPath, text: String(value), ...inheritedMetadata });
    return;
  }
  if (!value || typeof value !== "object" || seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    value.forEach((item, index) => collectTextSources(item, `${currentPath}[${index}]`, output, seen, inheritedMetadata));
    return;
  }
  const metadata = { ...inheritedMetadata, ...extractMessageMetadata(value) };
  Object.entries(value).forEach(([key, item]) => {
    collectTextSources(item, `${currentPath}.${key}`, output, seen, metadata);
  });
}

function extractMessageMetadata(value) {
  let messageId = null;
  let receivedAt = null;
  Object.entries(value).forEach(([key, item]) => {
    if (item == null || !["string", "number", "bigint"].includes(typeof item)) return;
    if (!messageId && MESSAGE_ID_KEY_PATTERN.test(key)) messageId = String(item).trim() || null;
    if (!receivedAt && MESSAGE_TIME_KEY_PATTERN.test(key)) receivedAt = parseTimestamp(item);
  });
  return {
    ...(messageId ? { messageId } : {}),
    ...(receivedAt ? { receivedAt } : {}),
  };
}

function findNearestTimestamp(text, targetIndex) {
  TEXT_TIME_PATTERN.lastIndex = 0;
  let nearest = null;
  let match;
  while ((match = TEXT_TIME_PATTERN.exec(text))) {
    const timestamp = parseTimestamp(match[1]);
    if (!timestamp) continue;
    const distance = Math.abs(match.index - targetIndex);
    if (!nearest || distance < nearest.distance) nearest = { timestamp, distance };
  }
  return nearest;
}

function parseTimestamp(value) {
  if (typeof value === "number" || typeof value === "bigint" || /^\d{10,13}$/.test(String(value).trim())) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return null;
    const timestamp = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
    return isReasonableTimestamp(timestamp) ? timestamp : null;
  }
  const normalized = String(value || "").trim().replace(/^(\d{4}[-\/.]\d{1,2}[-\/.]\d{1,2})\s+/, "$1T");
  const timestamp = Date.parse(normalized);
  return isReasonableTimestamp(timestamp) ? timestamp : null;
}

function isReasonableTimestamp(value) {
  return Number.isFinite(value) && value >= Date.UTC(2000, 0, 1) && value <= Date.UTC(2100, 0, 1);
}

function fingerprint(value) {
  return crypto.createHash("sha256").update(String(value)).digest("base64url").slice(0, 24);
}

function isInsideEmailAddress(text, codeStart, codeEnd) {
  let left = codeStart;
  while (left > 0 && /[^\s<>"'(),;:]/.test(text[left - 1])) left -= 1;
  let right = codeEnd;
  while (right < text.length && /[^\s<>"'(),;:]/.test(text[right])) right += 1;
  const token = text.slice(left, right);
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(token);
}

function isHtmlResponse(response, raw) {
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  return contentType.includes("html") || HTML_DOCUMENT_PATTERN.test(raw);
}

function discoverDynamicHtmlInboxEndpoints(html, pageUrl) {
  let baseUrl;
  try {
    baseUrl = new URL(pageUrl);
  } catch {
    return { detailTargets: [], jsonUrl: null };
  }

  // Extract detailBase / detailSuffix JS variables and up to MAX_HTML_DETAIL_FETCHES message IDs.
  const detailTargets = [];
  const baseMatch = html.match(/\b(?:var|let|const)\s+detailBase\s*=\s*(['"])([^'"]+)\1/);
  const suffixMatch = html.match(/\b(?:var|let|const)\s+detailSuffix\s*=\s*(['"])([^'"]+)\1/);
  if (baseMatch && suffixMatch) {
    const detailBase = baseMatch[2].replace(/\\\//g, "/");
    const detailSuffix = suffixMatch[2].replace(/\\\//g, "/");
    const itemIdPattern = /<a\b[^>]*\bdata-id=(['"])([^'"]+)\1[^>]*>/gi;
    const seenIds = new Set();
    let itemMatch;
    while ((itemMatch = itemIdPattern.exec(html)) && detailTargets.length < MAX_HTML_DETAIL_FETCHES) {
      const id = itemMatch[2].trim();
      if (!id || seenIds.has(id)) continue;
      seenIds.add(id);
      try {
        const detailUrl = new URL(`${detailBase}${encodeURIComponent(id)}${detailSuffix}`, baseUrl);
        if (detailUrl.origin === baseUrl.origin && validateMailApiUrl(detailUrl.href)) {
          detailTargets.push({ id, url: detailUrl.href });
        }
      } catch {
        // Ignore malformed detail URLs.
      }
    }
  }

  // Discover /messages/ -> /json/ latest-message endpoint when hinted by the page text.
  let jsonUrl = null;
  if (baseUrl.pathname.includes("/messages/") && /messages[\s\S]{0,40}json/i.test(normalizeText(html))) {
    try {
      const candidate = new URL(baseUrl.href);
      candidate.pathname = candidate.pathname.replace("/messages/", "/json/");
      if (candidate.origin === baseUrl.origin && validateMailApiUrl(candidate.href)) jsonUrl = candidate.href;
    } catch {
      jsonUrl = null;
    }
  }

  return { detailTargets, jsonUrl };
}

async function fetchDynamicHtmlInboxPayload(discovered, options) {
  const { fetchImpl, headers, signal } = options;
  const followHeaders = new Headers(headers);
  followHeaders.set("accept", "application/json, text/plain, */*");

  const fetchJson = async (targetUrl) => {
    const res = await fetchImpl(targetUrl, { method: "GET", headers: followHeaders, redirect: "follow", signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const bodyText = await readLimitedText(res, MAX_RESPONSE_BYTES);
    return JSON.parse(bodyText);
  };

  const jsonPromise = discovered.jsonUrl ? fetchJson(discovered.jsonUrl) : Promise.resolve(null);
  const detailPromises = discovered.detailTargets.map(async (target) => ({
    id: target.id,
    data: await fetchJson(target.url),
  }));

  const [jsonOutcome, ...detailOutcomes] = await Promise.allSettled([jsonPromise, ...detailPromises]);
  if (signal?.aborted) {
    const abortError = new Error("Aborted");
    abortError.name = "AbortError";
    throw abortError;
  }

  let succeededCount = 0;
  let timezoneSuffix = "";
  const messages = [];

  if (discovered.jsonUrl && jsonOutcome.status === "fulfilled" && jsonOutcome.value && typeof jsonOutcome.value === "object") {
    succeededCount += 1;
    const jsonResult = jsonOutcome.value;
    const rawTime = jsonResult?.message?.received_at || jsonResult?.received_at;
    const tzMatch = typeof rawTime === "string" ? rawTime.trim().match(TIMEZONE_SUFFIX_PATTERN) : null;
    if (tzMatch) timezoneSuffix = tzMatch[1];
    if (jsonResult.has_message !== false) messages.push(jsonResult);
  }

  for (const outcome of detailOutcomes) {
    if (outcome.status !== "fulfilled") continue;
    const { id, data } = outcome.value;
    if (!data || typeof data !== "object" || Array.isArray(data)) continue;
    succeededCount += 1;
    const entry = { id, ...data };
    if (timezoneSuffix) normalizeNaiveMessageTimestamps(entry, timezoneSuffix);
    messages.push(entry);
  }

  return succeededCount > 0 ? JSON.stringify({ messages }) : null;
}

function normalizeNaiveMessageTimestamps(entry, timezoneSuffix) {
  for (const [key, value] of Object.entries(entry)) {
    if (!MESSAGE_TIME_KEY_PATTERN.test(key) || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!NAIVE_DATETIME_PATTERN.test(trimmed)) continue;
    entry[key] = `${trimmed.replace(/^(\d{4}[-\/.]\d{1,2}[-\/.]\d{1,2})\s+/, "$1T")}${timezoneSuffix}`;
  }
}

function textVariants(text) {
  const variants = [String(text)];
  const compact = String(text).replace(/\s+/g, "");
  // 3. Support both data:text/...;base64,... Data URIs and plain Base64 text payloads.
  const dataUriMatch = compact.match(DATA_URI_BASE64_PATTERN);
  const base64Payload = dataUriMatch
    ? (dataUriMatch[1].length >= 16 ? dataUriMatch[1] : null)
    : (/^[A-Za-z0-9+/]+={0,2}$/.test(compact) && compact.length >= 24 && compact.length % 4 === 0 ? compact : null);
  if (base64Payload) {
    try {
      const decoded = Buffer.from(base64Payload, "base64").toString("utf8");
      const printable = [...decoded].filter((char) => /[\s\x20-\x7e\u4e00-\u9fff]/.test(char)).length;
      if (decoded && printable / decoded.length > 0.85) variants.push(decoded);
    } catch {
      // Ignore values that only resemble base64.
    }
  }
  return variants;
}

function normalizeText(text) {
  return decodeEntities(String(text))
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n")
    .replace(/[\u00a0\u2000-\u200b\u2028\u2029\u3000]/g, " ");
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;|&#160;|&#xa0;/gi, " ")
    .replace(/&NewLine;|&#10;|&#x0a;/gi, "\n")
    .replace(/&Tab;|&#9;|&#x09;/gi, "\t")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;|&#34;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

async function readLimitedText(response, limit) {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (contentLength > limit) throw new Error("收码接口响应超过 2 MB 限制");
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error("收码接口响应超过 2 MB 限制");
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}
