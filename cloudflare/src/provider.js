import { hasCredentialEcho } from "./config.js";
import { HttpError, isRecord, mediaType, NO_STORE, parseJSON, readBytes } from "./http.js";
import { base64Size, imageTooLarge, invalidImage, MAX_RASTER_BYTES, rasterType } from "./raster.js";

const MAX_PROVIDER_BYTES = 24 * 1024 * 1024;
const MAX_SINGLE_IMAGE_JSON_BYTES = Math.ceil(MAX_RASTER_BYTES / 3) * 4 + 64 * 1024;

function invalidResponse() {
  return new HttpError(502, "上游没有返回有效的 OpenAI Images 响应。", "invalid_upstream_response");
}

function providerTimeout() {
  return new HttpError(504, "上游生图服务响应超时，请稍后再试。", "upstream_timeout");
}

function upstreamError(status) {
  if ([400, 404, 413, 415, 422].includes(status)) {
    return new HttpError(status, "上游拒绝了请求，请检查模型、接口路径及参数是否受支持。", "upstream_rejected_request");
  }
  if (status === 429) return new HttpError(429, "上游请求过多或额度不足，请稍后再试。", "upstream_rate_limited");
  if (status === 408 || status === 504) return providerTimeout();
  return new HttpError(502, "上游生图服务暂不可用，请联系管理员。", "upstream_unavailable");
}

function hasImageURL(value) {
  if (typeof value !== "string") return false;
  const url = URL.parse(value);
  return !!url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password;
}

async function readImage(image, provider, workerHost, signal, limit) {
  let bytes, base64, claimedType;
  if (typeof image.b64_json === "string" && image.b64_json.length) {
    const size = base64Size(image.b64_json);
    if (!size) throw invalidImage();
    if (size > limit) throw imageTooLarge();
    base64 = image.b64_json;
    bytes = Uint8Array.fromBase64(base64);
  } else {
    const url = typeof image.url === "string" ? URL.parse(image.url) : null;
    if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash
        || url.hostname === workerHost || !provider.resultHosts.has(url.hostname)) {
      throw new HttpError(502, "上游返回了未受信任的图像网址；请配置 Base64 返回或受信任的结果域名。", "untrusted_image_url");
    }
    const download = await fetch(url, {
      headers: { Accept: "image/png, image/jpeg, image/webp" },
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    claimedType = mediaType(download);
    if (!download.ok || !["image/png", "image/jpeg", "image/webp", "application/octet-stream", undefined].includes(claimedType)) {
      await download.body?.cancel().catch(() => {});
      throw invalidImage();
    }
    bytes = await readBytes(download, limit, imageTooLarge());
  }
  if (bytes.byteLength > limit) throw imageTooLarge();
  const type = rasterType(bytes);
  if (claimedType && claimedType !== "application/octet-stream" && type !== claimedType) throw invalidImage();
  return { bytes, type, base64 };
}

async function studioImages(data, provider, workerHost, signal, secrets) {
  if (data.length > 4) throw imageTooLarge();
  const images = [];
  let remaining = MAX_RASTER_BYTES;
  for (const image of data) {
    const { bytes, type, base64 = bytes.toBase64() } = await readImage(image, provider, workerHost, signal, remaining);
    if (hasCredentialEcho(base64, secrets)) throw invalidImage();
    images.push({ data_url: `data:${type};base64,${base64}` });
    remaining -= bytes.byteLength;
  }
  return images;
}

export async function requestImages(body, provider, { studio, workerHost, secrets, singleRaster = false }) {
  const signal = AbortSignal.timeout(provider.timeoutMs);
  try {
    const response = await fetch(provider.endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${provider.key}`,
        ...(!(body instanceof FormData) && { "Content-Type": "application/json" }),
        Accept: "application/json",
      },
      body,
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw upstreamError(response.status);
    }
    const type = mediaType(response);
    if (type !== "application/json" && !type?.endsWith("+json")) {
      await response.body?.cancel().catch(() => {});
      throw invalidResponse();
    }
    const raw = await readBytes(response, singleRaster ? MAX_SINGLE_IMAGE_JSON_BYTES : MAX_PROVIDER_BYTES,
      new HttpError(502, "上游返回的数据超过允许的大小。", "upstream_response_too_large"));
    const payload = parseJSON(raw);
    if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length === 0
        || !payload.data.every((item) => isRecord(item) && (hasImageURL(item.url) || base64Size(item.b64_json)))
        || hasCredentialEcho(payload, secrets)) {
      throw invalidResponse();
    }
    if (singleRaster) {
      if (payload.data.length !== 1) throw invalidResponse();
      return await readImage(payload.data[0], provider, workerHost, signal, MAX_RASTER_BYTES);
    }
    if (studio) {
      const images = await studioImages(payload.data, provider, workerHost, signal, secrets);
      return Response.json({ images }, { headers: NO_STORE });
    }
    // Preserve original compatible response bytes, including metadata the workbench does not use.
    return new Response(raw, { status: response.status, headers: { ...NO_STORE, "Content-Type": "application/json" } });
  } catch (error) {
    if (signal.aborted) throw providerTimeout();
    if (error instanceof HttpError) throw error;
    if (error instanceof SyntaxError) throw invalidResponse();
    throw upstreamError(502);
  }
}
