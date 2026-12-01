import { hasCredentialEcho } from "./config.js";
import { HttpError, isRecord, mediaType, NO_STORE, parseJSON, readBytes } from "./http.js";
import { base64Size, imageTooLarge, invalidImage, MAX_RESULT_BYTES, rasterType } from "./raster.js";

const MAX_PROVIDER_BYTES = 24 * 1024 * 1024;
const IMAGE_JSON_OVERHEAD = 64 * 1024;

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

function resultURL(value) {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url : null;
}

function downloadFailure(signal) {
  return signal.aborted ? new HttpError(504, "已取得图片链接，但下载超时。", "image_download_timeout")
    : new HttpError(502, "已取得图片链接，但无法下载图像。", "image_download_failed");
}

async function downloadImage(url, allowedHosts, workerHost, signal, limit) {
  if (url.protocol !== "https:" || url.port || url.hash || url.hostname === workerHost || !allowedHosts.has(url.hostname)) {
    throw new HttpError(502, "上游返回了未受信任的图像网址；请配置 Base64 返回或受信任的结果域名。", "untrusted_image_url");
  }
  try {
    const download = await fetch(url, {
      headers: { Accept: "image/png, image/jpeg, image/webp" },
      redirect: "manual",
      cache: "no-store",
      signal,
    });
    const claimedType = mediaType(download);
    if (!download.ok) {
      await download.body?.cancel().catch(() => {});
      throw downloadFailure(signal);
    }
    if (claimedType !== undefined && !["image/png", "image/jpeg", "image/webp", "application/octet-stream"].includes(claimedType)) {
      await download.body?.cancel().catch(() => {});
      throw invalidImage();
    }
    return { bytes: await readBytes(download, limit, imageTooLarge()), claimedType };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw downloadFailure(signal);
  }
}

async function readImage(image, provider, workerHost, signal, limit) {
  if (!isRecord(image)) throw invalidResponse();
  const base64 = typeof image.b64_json === "string" && image.b64_json.length ? image.b64_json : undefined;
  const size = base64Size(base64);
  let bytes, claimedType;
  if (size) {
    if (size > limit) throw imageTooLarge();
    bytes = Uint8Array.fromBase64(base64);
  } else {
    const url = resultURL(image.url);
    if (!url) throw invalidResponse();
    if (base64) throw invalidImage(); // An invalid inline result must not trigger a fallback fetch.
    ({ bytes, claimedType } = await downloadImage(url, provider.resultHosts, workerHost, signal, limit));
  }
  if (bytes.byteLength > limit) throw imageTooLarge();
  const type = rasterType(bytes);
  if (claimedType && claimedType !== "application/octet-stream" && type !== claimedType) throw invalidImage();
  return { bytes, type, base64 };
}

async function studioImages(data, provider, workerHost, signal, secrets) {
  if (data.length > 4) throw imageTooLarge();
  const images = [];
  let remaining = MAX_RESULT_BYTES;
  for (const image of data) {
    const { bytes, type, base64 = bytes.toBase64() } = await readImage(image, provider, workerHost, signal, remaining);
    if (hasCredentialEcho(base64, secrets)) throw invalidImage();
    images.push({ data_url: `data:${type};base64,${base64}` });
    remaining -= bytes.byteLength;
  }
  return images;
}

async function callImagesAPI(body, provider, signal, rasterLimit, secrets) {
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
    // Bound both the upstream JSON envelope and (later) the decoded raster. Use the
    // actual route budget; references do not need a 16 MiB result's Base64 allowance.
    const maxJSON = rasterLimit === undefined ? MAX_PROVIDER_BYTES : 4 * Math.ceil(rasterLimit / 3) + IMAGE_JSON_OVERHEAD;
    const raw = await readBytes(response, maxJSON,
      new HttpError(502, "上游返回的数据超过允许的大小。", "upstream_response_too_large"));
    const payload = parseJSON(raw);
    if (!isRecord(payload) || !Array.isArray(payload.data) || payload.data.length === 0
        || hasCredentialEcho(payload, secrets)) {
      throw invalidResponse();
    }
    // For UI routes keep only parsed image records, not the input JSON buffer during raster reads/decoding.
    if (rasterLimit !== undefined) return payload.data;
    if (!payload.data.every((item) => isRecord(item) && (resultURL(item.url) || base64Size(item.b64_json)))) {
      throw invalidResponse();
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

export async function requestImages(body, provider, { studio, workerHost, secrets, singleRasterLimit }) {
  const signal = AbortSignal.timeout(provider.timeoutMs);
  const rasterLimit = studio ? MAX_RESULT_BYTES : singleRasterLimit;
  const result = await callImagesAPI(body, provider, signal, rasterLimit, secrets);
  if (studio) return Response.json({ images: await studioImages(result, provider, workerHost, signal, secrets) }, { headers: NO_STORE });
  if (singleRasterLimit === undefined) return result;
  if (result.length !== 1) throw invalidResponse();
  const { bytes, type } = await readImage(result[0], provider, workerHost, signal, singleRasterLimit);
  return { bytes, type };
}
