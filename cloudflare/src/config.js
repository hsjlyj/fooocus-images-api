import { HttpError } from "./http.js";

// Separate, high-entropy app tokens; user-supplied provider keys may use other visible ASCII.
const TOKEN = /^[A-Za-z0-9_-]{32,256}$/;
const KEY = /^[!-~]{1,4096}$/;
const MODEL = /^[!-~]{1,200}$/;
const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOST_SUFFIX = /^(?:localhost|local|internal|lan|home|arpa|invalid|onion)$/;
const encoder = new TextEncoder();

export function configuredKey(env) {
  return typeof env.OPENAI_API_KEY === "string" && KEY.test(env.OPENAI_API_KEY)
    ? env.OPENAI_API_KEY : null;
}

function configuredTextKey(env) {
  return typeof env.TEXT_MODEL_API_KEY === "string" && KEY.test(env.TEXT_MODEL_API_KEY)
    ? env.TEXT_MODEL_API_KEY : null;
}

function containsSecret(value, secrets) {
  return secrets.some((secret) => value.includes(secret));
}

export function secretsToProtect(env) {
  return [configuredKey(env), configuredTextKey(env), env.FOOOCUS_ADMIN_TOKEN, env.FOOOCUS_GENERATION_TOKEN]
    .filter((value) => typeof value === "string" && value.length > 0);
}

export function publicModel(env) {
  const value = env.OPENAI_IMAGE_MODEL;
  return typeof value === "string" && MODEL.test(value) && !containsSecret(value, secretsToProtect(env))
    ? value : null;
}

export function requireOrigin(request, url, requireMarker = false) {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  if ((origin !== null && origin !== url.origin) || (site !== null && site !== "same-origin")
      || (requireMarker && request.headers.get("X-Fooocus-Request") !== "1")) {
    throw new HttpError(403, "请从当前 Fooocus 页面提交请求。", "origin_forbidden");
  }
  if (url.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) {
    throw new HttpError(403, "请使用 HTTPS 访问 Fooocus。", "https_required");
  }
}

function tokenBytes(token) {
  const bytes = new Uint8Array(256);
  encoder.encodeInto(token, bytes);
  return bytes;
}

export function requireRole(request, env, role) {
  const admin = role === "admin";
  const token = admin ? env.FOOOCUS_ADMIN_TOKEN : env.FOOOCUS_GENERATION_TOKEN;
  const other = admin ? env.FOOOCUS_GENERATION_TOKEN : env.FOOOCUS_ADMIN_TOKEN;
  if (typeof token !== "string" || !TOKEN.test(token) || token === other
      || token === configuredKey(env) || token === configuredTextKey(env)) {
    throw new HttpError(admin ? 403 : 503, admin ? "未启用管理员访问，请检查部署配置。"
      : "尚未配置可用的生图访问令牌，请联系管理员。", "authorization_not_configured");
  }

  const supplied = /^Bearer ([A-Za-z0-9_-]{32,256})$/i.exec(request.headers.get("Authorization") ?? "")?.[1];
  if (!supplied || !crypto.subtle.timingSafeEqual(tokenBytes(supplied), tokenBytes(token))) {
    throw new HttpError(401, admin ? "管理员令牌无效。" : "需要有效的生图访问令牌。", "invalid_api_key",
      { headers: { "WWW-Authenticate": "Bearer" } });
  }
}

function publicHostname(host) {
  const labels = host.split(".");
  const tld = labels.at(-1);
  return host.length <= 253 && labels.length >= 2 && /^[a-z]/.test(tld)
    && !HOST_SUFFIX.test(tld) && labels.every((label) => HOST_LABEL.test(label));
}

function apiRoot(value, workerURL, terminalPath) {
  // Validate the original spelling before URL normalization can hide credentials or dot segments.
  const base = typeof value === "string"
    ? /^https:\/\/([a-z0-9.-]+)(?::443)?((?:\/[a-z0-9._~-]+)*\/?)$/i.exec(value.trim()) : null;
  if (!base) return null;
  const [, hostname, path] = base;
  const host = hostname.toLowerCase();
  if (!publicHostname(host) || host === workerURL.hostname || terminalPath.test(path)
      || path.split("/").some((part) => part === "." || part === "..")) return null;
  return `https://${host}${path.replace(/\/$/, "")}`;
}

function unavailable() {
  return new HttpError(503, "生图服务未正确配置，请联系管理员检查 Worker 环境变量和 Secret。", "upstream_not_configured");
}

export function loadProvider(env, workerURL, studio) {
  const key = configuredKey(env);
  const root = apiRoot(env.OPENAI_BASE_URL, workerURL, /\/images\/(?:generations|edits|variations)\/?$/i);
  const model = publicModel(env);
  const hasModel = env.OPENAI_IMAGE_MODEL !== undefined && env.OPENAI_IMAGE_MODEL !== "";
  const seconds = Number(env.FOOOCUS_IMAGE_TIMEOUT ?? 120);
  if (!key || !root || (hasModel && !model) || !Number.isFinite(seconds) || seconds <= 0 || seconds > 600) {
    throw unavailable();
  }
  const endpoint = `${root}/images/generations`;
  const resultHosts = new Set();
  let responseFormat;
  if (studio) {
    const hosts = env.FOOOCUS_RESULT_HOSTS ?? "";
    const format = env.FOOOCUS_IMAGE_RESPONSE_FORMAT ?? "";
    if (typeof hosts !== "string" || typeof format !== "string") throw unavailable();
    const allowed = hosts.trim().toLowerCase();
    if (allowed) {
      for (const entry of allowed.split(",")) {
        const name = entry.trim();
        if (!publicHostname(name)) throw unavailable();
        resultHosts.add(name);
      }
    }
    responseFormat = format.trim() || undefined;
    if (responseFormat && responseFormat !== "b64_json" && responseFormat !== "url") throw unavailable();
    if (responseFormat === "url" && !resultHosts.size) throw unavailable();
  }
  return { key, root, endpoint, model, timeoutMs: Math.ceil(seconds * 1000), resultHosts, responseFormat };
}

export function loadComicProviders(env, workerURL) {
  const key = configuredTextKey(env);
  const root = apiRoot(env.TEXT_MODEL_BASE_URL, workerURL, /\/chat\/completions\/?$/i);
  const model = env.TEXT_MODEL_NAME;
  const seconds = Number(env.FOOOCUS_TEXT_TIMEOUT ?? 45);
  const secrets = secretsToProtect(env);
  if (!key || !root || typeof model !== "string" || !MODEL.test(model)
      || containsSecret(root, secrets) || containsSecret(model, secrets)
      || !Number.isFinite(seconds) || seconds <= 0 || seconds > 120) {
    throw new HttpError(503, "漫画文本模型未正确配置，请联系管理员检查 TEXT_MODEL_* 和 Secret。", "text_model_not_configured");
  }

  const reference = env.FOOOCUS_COMIC_REFERENCE_MODE ?? "off";
  const size = env.FOOOCUS_COMIC_IMAGE_SIZE ?? "";
  if (!["off", "edits"].includes(reference) || !["", "1024x1024", "1536x1024", "1024x1536"].includes(size)) {
    throw new HttpError(503, "漫画生图模式或尺寸配置无效，请联系管理员。", "comic_image_not_configured");
  }
  const image = loadProvider(env, workerURL, true);
  if (containsSecret(image.root, secrets)) throw unavailable();
  return {
    text: { key, endpoint: `${root}/chat/completions`, model, timeoutMs: Math.ceil(seconds * 1000) },
    image: { ...image, size, editsEndpoint: `${image.root}/images/edits` },
    mode: reference === "edits" ? "reference" : "prompt",
    secrets,
  };
}

// Do not deliver a provider echo of any credential, even if it came back as a JSON escape.
export function hasCredentialEcho(value, secrets) {
  if (typeof value === "string") return containsSecret(value, secrets);
  const stack = [value];
  while (stack.length) {
    const current = stack.pop();
    if (current === null || typeof current !== "object") continue;
    for (const key in current) {
      if (!Object.hasOwn(current, key)) continue;
      const item = current[key];
      if (containsSecret(key, secrets) || (typeof item === "string" && containsSecret(item, secrets))) return true;
      if (item !== null && typeof item === "object") stack.push(item);
    }
  }
  return false;
}
