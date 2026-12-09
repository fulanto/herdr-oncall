import { panelLabels } from "./desktop.mjs";
import { BLOCKED_HINT } from "./format.mjs";
import { sleep } from "./paths.mjs";

// Feishu and Lark are one platform on two sets of hosts. Which one a user is on
// is the tenant's brand, reported by the registration that created the app.
const HOSTS = {
  feishu: { open: "https://open.feishu.cn", accounts: "https://accounts.feishu.cn" },
  lark: { open: "https://open.larksuite.com", accounts: "https://accounts.larksuite.com" },
};

export function feishuBrand(raw) {
  return String(raw ?? "").trim().toLowerCase() === "lark" ? "lark" : "feishu";
}

export function feishuHosts(brand) {
  return HOSTS[feishuBrand(brand)];
}

export function feishuCreds(env = process.env) {
  const appId = env.FEISHU_APP_ID?.trim();
  const appSecret = env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) {
    return undefined;
  }
  return { appId, appSecret, brand: feishuBrand(env.FEISHU_DOMAIN) };
}

// The one Feishu user allowed to drive panes: whoever scanned the pairing code.
export function feishuOpenId(env = process.env) {
  return env.FEISHU_OPEN_ID?.trim() || undefined;
}

// One door for every Feishu HTTP call, so the timeout and the tolerant body
// parse are decided in a single place, as `telegramApi` does for Telegram.
// With `bytes`, a successful answer that is not JSON is a file: it comes back
// as `bytes` with its `contentType`, at most `maxBytes` of it. An error is
// still JSON (`{ code, msg }`), so it is parsed as before.
export async function feishuFetch(url, options = {}) {
  const { method = "POST", body, form, headers = {}, timeoutMs = 15_000, fetchImpl = fetch, bytes = false, maxBytes } = options;
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) };
  if (form) {
    init.headers["content-type"] = "application/x-www-form-urlencoded";
    init.body = new URLSearchParams(form).toString();
  } else if (body !== undefined) {
    init.headers["content-type"] = "application/json; charset=utf-8";
    init.body = JSON.stringify(body);
  }
  const response = await fetchImpl(url, init);
  const contentType = response.headers?.get?.("content-type") ?? "";
  if (bytes && response.ok && !/json/i.test(contentType)) {
    return { ok: true, status: response.status, contentType, bytes: await readBytes(response, maxBytes), text: "" };
  }
  const text = await response.text().catch(() => "");
  return { ok: response.ok, status: response.status, text, json: parseBody(text) };
}

function tooLarge(limit) {
  return Object.assign(new Error(`larger than ${limit} bytes`), { tooLarge: true, limit });
}

// The body, given up on as soon as it passes `maxBytes`, so a huge file is
// never held in memory whole.
async function readBytes(response, maxBytes) {
  const declared = Number(response.headers?.get?.("content-length"));
  if (maxBytes && declared > maxBytes) {
    throw tooLarge(maxBytes);
  }
  const reader = response.body?.getReader?.();
  if (!reader) {
    const whole = new Uint8Array(await response.arrayBuffer());
    if (maxBytes && whole.length > maxBytes) {
      throw tooLarge(maxBytes);
    }
    return whole;
  }
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    size += value.length;
    if (maxBytes && size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooLarge(maxBytes);
    }
    chunks.push(value);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    whole.set(chunk, at);
    at += chunk.length;
  }
  return whole;
}

function parseBody(text) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// A tenant token lasts two hours. The hook is one process per event and fetches
// its own; the poller lives for days and reuses one until it is close to expiry.
const tokens = new Map();
const TOKEN_MARGIN_MS = 5 * 60_000;

async function tenantToken(creds, { fetchImpl, fresh = false } = {}) {
  const key = `${creds.brand}:${creds.appId}`;
  const cached = tokens.get(key);
  if (!fresh && cached && cached.exp - Date.now() > TOKEN_MARGIN_MS) {
    return cached.token;
  }
  const { json, status } = await feishuFetch(
    `${feishuHosts(creds.brand).open}/open-apis/auth/v3/tenant_access_token/internal`,
    { body: { app_id: creds.appId, app_secret: creds.appSecret }, fetchImpl },
  );
  if (json?.code !== 0 || !json.tenant_access_token) {
    throw new Error(`feishu token failed: ${json?.code ?? status} ${json?.msg || ""}`.trim());
  }
  tokens.set(key, { token: json.tenant_access_token, exp: Date.now() + Number(json.expire || 7200) * 1000 });
  return json.tenant_access_token;
}

// What Feishu answers when a cached token was revoked or rotated early: worth
// one retry with a fresh token, never a loop.
const STALE_TOKEN_CODES = new Set([99991661, 99991663, 99991668]);

// The answers from tenant_access_token/internal that say the app itself can no
// longer get a token, so a new bot is the only way forward. That endpoint's
// page names the platform's 服务端错误码说明 as its error-code reference
// (https://open.feishu.cn/document/ukTMukTMukTM/ugjM14COyUjL4ITN), and these
// are the rows there about the app's own state:
//   10014  app unauthorized    应用状态不可用，检查应用是否停用 (app disabled)
//   10015  wrong app secret    App Secret 错误 (the secret was reset)
// Nothing else counts, however permanent it sounds. 21001, an access-control
// policy refusal, comes back from this same endpoint as HTTP 200 and then goes
// away by itself (larksuite/openclaw-lark#639); 10003 is only "a parameter is
// missing or wrong"; 10013 is "get tenant access token fail". Reading those as
// a dead bot is how a working machine would be sent to scan again, which
// creates a second bot — the very thing this check is here to prevent.
const DEAD_APP_CODES = new Set([10014, 10015]);

// Does Feishu still take these credentials? Asked fresh, not from the cache:
// the question is what Feishu says now. Returns { ok: true } |
// { ok: false, rejected: true, detail } | { ok: false, rejected: false, detail }.
//
// `rejected` means Feishu answered that the app is disabled or its secret is
// wrong (`DEAD_APP_CODES`), and only that makes a new bot the way forward. Any
// other answer, a network that cannot reach Feishu, a 5xx or a rate limit says
// nothing certain about the bot: the caller keeps the pairing and reports.
export async function feishuVerifyCreds(creds, { fetchImpl } = {}) {
  let result;
  try {
    result = await feishuFetch(
      `${feishuHosts(creds.brand).open}/open-apis/auth/v3/tenant_access_token/internal`,
      { body: { app_id: creds.appId, app_secret: creds.appSecret }, fetchImpl },
    );
  } catch (error) {
    return { ok: false, rejected: false, detail: error?.message || String(error), error };
  }
  const { json, status } = result;
  if (json?.code === 0 && json.tenant_access_token) {
    tokens.set(`${creds.brand}:${creds.appId}`, {
      token: json.tenant_access_token,
      exp: Date.now() + Number(json.expire || 7200) * 1000,
    });
    return { ok: true };
  }
  const detail = `${json?.code ?? `HTTP ${status}`} ${json?.msg || ""}`.trim();
  return { ok: false, rejected: DEAD_APP_CODES.has(json?.code), detail };
}

// Returns the JSON answer, or with `bytes` the file ({ bytes, contentType }).
// A refusal throws, carrying Feishu's code as `feishuCode` (or the HTTP status
// as `httpStatus` when there is none) and its message as `detail`.
export async function feishuApi(creds, method, path, body, { fetchImpl, bytes = false, maxBytes, timeoutMs } = {}) {
  for (let attempt = 0; ; attempt++) {
    const token = await tenantToken(creds, { fetchImpl, fresh: attempt > 0 });
    const result = await feishuFetch(`${feishuHosts(creds.brand).open}/open-apis${path}`, {
      method,
      body,
      headers: { authorization: `Bearer ${token}` },
      fetchImpl,
      bytes,
      maxBytes,
      ...(timeoutMs ? { timeoutMs } : {}),
    });
    if (bytes && result.bytes) {
      return { bytes: result.bytes, contentType: result.contentType };
    }
    const code = result.json?.code;
    if (code === 0 && !bytes) {
      return result.json;
    }
    if (attempt === 0 && STALE_TOKEN_CODES.has(code)) {
      continue;
    }
    const detail = result.json?.msg || result.text.slice(0, 200);
    throw Object.assign(new Error(`feishu ${method} ${path.split("?")[0]} failed: ${code ?? result.status} ${detail}`.trim()), {
      ...(code === undefined ? { httpStatus: result.status } : { feishuCode: code }),
      detail,
    });
  }
}

// The largest image taken from a chat. Feishu serves images up to 100 MB
// (获取消息中的资源文件, https://open.feishu.cn/document/server-docs/im-v1/message/get-2);
// the poller reads one into memory, so it stops well short of that.
export const FEISHU_IMAGE_MAX_BYTES = 30 * 1024 * 1024;

// An image in a message the bot received, a plain `image` message's or one
// inside a rich-text post, both `type=image`. The answer is the file itself.
export async function downloadFeishuImage(creds, messageId, imageKey, { fetchImpl, maxBytes = FEISHU_IMAGE_MAX_BYTES } = {}) {
  return feishuApi(
    creds,
    "GET",
    `/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(imageKey)}?type=image`,
    undefined,
    { fetchImpl, bytes: true, maxBytes, timeoutMs: 60_000 },
  );
}

function plainDiv(content) {
  return { tag: "div", text: { tag: "plain_text", content } };
}

// In Feishu, typing an answer to a particular ping means quoting it.
export const FEISHU_HINT = "tap a button, or quote this card to type an answer";

// A blocked ping with choices: the same text Telegram sends, then one button per
// choice. Plain text throughout, like every other message this plugin sends.
// `note` replaces the buttons once one was pressed, so the card says what
// happened and cannot be pressed a second time; the hint about pressing goes
// with them. `keep` leaves the buttons under the note: the tap was not typed
// anywhere, and the card can still be used.
export function feishuCard({ text, options = [], note, keep = false }) {
  const full = String(text ?? "");
  const body = full.endsWith(BLOCKED_HINT) ? full.slice(0, -BLOCKED_HINT.length).trimEnd() : full;
  const pressable = options.length > 0 && (!note || keep);
  const elements = [plainDiv(pressable ? `${body}\n\n${FEISHU_HINT}` : body)];
  panelLabels(pressable ? options : []).forEach((label, index) => {
    const option = options[index];
    elements.push({
      tag: "button",
      text: { tag: "plain_text", content: label },
      type: "default",
      width: "fill",
      behaviors: [{ type: "callback", value: { send: String(option.send || option.key) } }],
    });
  });
  if (note) {
    elements.push(plainDiv(note));
  }
  return { schema: "2.0", config: { update_multi: true }, body: { elements } };
}

export async function sendFeishu(creds, openId, text, { options = [], fetchImpl } = {}) {
  const json = await feishuApi(
    creds,
    "POST",
    "/im/v1/messages?receive_id_type=open_id",
    { receive_id: openId, ...feishuMessage(text, options) },
    { fetchImpl },
  );
  return json?.data?.message_id;
}

function feishuMessage(text, options) {
  return options.length
    ? { msg_type: "interactive", content: JSON.stringify(feishuCard({ text, options })) }
    : { msg_type: "text", content: JSON.stringify({ text }) };
}

// A message sent as a reply to another one, so it shows up under it in the
// chat: the main session's answer under the message that asked for it.
export async function replyFeishu(creds, messageId, text, { options = [], fetchImpl } = {}) {
  const json = await feishuApi(
    creds,
    "POST",
    `/im/v1/messages/${encodeURIComponent(messageId)}/reply`,
    feishuMessage(text, options),
    { fetchImpl },
  );
  return json?.data?.message_id;
}

export async function updateFeishuCard(creds, messageId, card, { fetchImpl } = {}) {
  await feishuApi(
    creds,
    "PATCH",
    `/im/v1/messages/${encodeURIComponent(messageId)}`,
    { content: JSON.stringify(card) },
    { fetchImpl },
  );
}

// Where the long connection lives this time. The URL carries the service id
// every ping has to name.
export async function feishuWsEndpoint(creds, { fetchImpl } = {}) {
  const { json, status } = await feishuFetch(`${feishuHosts(creds.brand).open}/callback/ws/endpoint`, {
    body: { AppID: creds.appId, AppSecret: creds.appSecret },
    headers: { locale: "zh" },
    fetchImpl,
  });
  if (json?.code !== 0 || !json?.data?.URL) {
    throw new Error(`feishu ws endpoint failed: ${json?.code ?? status} ${json?.msg || ""}`.trim());
  }
  const url = json.data.URL;
  const pingSec = Number(json.data.ClientConfig?.PingInterval);
  return {
    url,
    serviceId: Number(new URL(url).searchParams.get("service_id") || 0),
    pingMs: pingSec > 0 ? pingSec * 1000 : 120_000,
  };
}

// Scan-to-pair is Feishu's app registration, a device flow: `begin` hands back a
// code and a page to open in the Feishu app, and polling with the code returns
// a newly created app's credentials plus the open_id of whoever scanned. The
// protocol always starts on the Feishu hosts, whatever the user's brand.
const REGISTRATION_PATH = "/oauth/v1/app/registration";

function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

export async function feishuRegistrationBegin({ fetchImpl } = {}) {
  const { json, status } = await feishuFetch(`${HOSTS.feishu.accounts}${REGISTRATION_PATH}`, {
    form: {
      action: "begin",
      archetype: "PersonalAgent",
      auth_method: "client_secret",
      request_user_info: "open_id tenant_brand",
    },
    timeoutMs: 30_000,
    fetchImpl,
  });
  if (!json || json.error || status >= 400) {
    throw new Error(`feishu registration failed: ${json?.error_description || json?.error || `HTTP ${status}`}`);
  }
  if (!json.device_code) {
    throw new Error("feishu registration failed: no device_code in the response");
  }
  const url =
    json.verification_uri_complete ||
    `${HOSTS.feishu.open}/page/cli?user_code=${encodeURIComponent(json.user_code ?? "")}`;
  return {
    deviceCode: json.device_code,
    url,
    interval: positive(json.interval, 5),
    // The protocol spells it expire_in; older responses said expires_in.
    expiresIn: positive(json.expire_in ?? json.expires_in, 600),
  };
}

// Polls until the scan is approved, refused, or runs out of time. Returns
// { kind: "paired", appId, appSecret, openId, brand } | { kind: "denied" } |
// { kind: "expired" } | { kind: "cancelled" } | { kind: "error", message }.
// A Lark user's tenant shows up in a poll as `user_info.tenant_brand`, and the
// credentials are issued on the Lark hosts, so polling moves there once.
export async function feishuRegistrationWait({
  deviceCode,
  interval = 5,
  expiresAt,
  wanted = () => true,
  fetchImpl,
  wait = sleep,
  now = Date.now,
}) {
  let brand = "feishu";
  let switched = false;
  let delay = interval;
  let immediate = true;
  while (true) {
    if (!immediate) {
      await wait(delay * 1000);
    }
    immediate = false;
    if (!wanted()) {
      return { kind: "cancelled" };
    }
    if (now() >= expiresAt) {
      return { kind: "expired" };
    }
    let json;
    try {
      ({ json } = await feishuFetch(`${HOSTS[brand].accounts}${REGISTRATION_PATH}`, {
        form: { action: "poll", device_code: deviceCode },
        fetchImpl,
      }));
    } catch {
      json = undefined;
    }
    if (!json) {
      delay = Math.min(delay + 1, 60);
      continue;
    }
    const reported = json.user_info?.tenant_brand;
    if (!switched && reported && feishuBrand(reported) !== brand) {
      brand = feishuBrand(reported);
      switched = true;
      immediate = true;
      continue;
    }
    if (!json.error) {
      if (json.client_id && json.client_secret) {
        return {
          kind: "paired",
          appId: json.client_id,
          appSecret: json.client_secret,
          openId: json.user_info?.open_id,
          brand,
        };
      }
      continue;
    }
    switch (json.error) {
      case "authorization_pending":
        continue;
      case "slow_down":
        delay = Math.min(delay + 5, 60);
        continue;
      case "access_denied":
        return { kind: "denied" };
      case "expired_token":
      case "invalid_grant":
        return { kind: "expired" };
      default:
        return { kind: "error", message: json.error_description || json.error };
    }
  }
}
