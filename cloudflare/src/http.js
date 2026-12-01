export const NO_STORE = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
};

export class HttpError extends Error {
  constructor(status, message, code, { param = null, headers = {} } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.param = param;
    this.headers = headers;
  }
}

export function json(payload, status = 200, headers = {}) {
  return Response.json(payload, { status, headers: { ...NO_STORE, ...headers } });
}

export function errorResponse(error, format) {
  const issue = error instanceof HttpError ? error
    : new HttpError(500, "Fooocus 暂时无法处理请求。", "internal_error");
  const { status, message, param, code, headers } = issue;
  if (format === "studio") return json({ error: message, code }, status, headers);
  if (format !== "openai") return json({ error: message }, status, headers);

  const type = status === 401 ? "authentication_error"
    : status === 429 ? "rate_limit_error"
    : status >= 500 ? "server_error" : "invalid_request_error";
  return json({ error: { message, type, param, code } }, status, headers);
}

export function mediaType(message) {
  return message.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
}

// Fetch bodies may be chunked or decompressed by the runtime, so a length header alone is not a bound.
export async function readBytes(message, limit, sizeError) {
  if (Number(message.headers.get("Content-Length")) > limit) {
    await message.body?.cancel().catch(() => {});
    throw sizeError;
  }
  if (!message.body) return new Uint8Array();
  const reader = message.body.getReader();
  try {
    const chunks = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel().catch(() => {});
        throw sizeError;
      }
      chunks.push(value);
    }
    if (chunks.length === 1) return chunks[0];
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } finally {
    reader.releaseLock();
  }
}

export function parseJSON(bytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

export function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function limitRequest(binding, key, label) {
  let success;
  try {
    ({ success } = await binding.limit({ key }));
  } catch {
    // Fail closed rather than using a paid upstream when the Worker limiter is unavailable.
  }
  if (success === false) throw new HttpError(429, `${label}请求过于频繁，请稍后再试。`, "rate_limited");
  if (success !== true) throw new HttpError(503, `${label}限流暂不可用，请联系管理员。`, "rate_limit_unavailable");
}
