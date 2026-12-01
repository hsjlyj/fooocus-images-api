import { handleComic } from "./comic.js";
import { configuredKey, loadProvider, publicModel, requireOrigin, requireRole, secretsToProtect } from "./config.js";
import { errorResponse, HttpError, isRecord, json, limitRequest, mediaType, parseJSON, readBytes } from "./http.js";
import { requestImages } from "./provider.js";

const REQUEST_BYTES = 64 * 1024;
const UI_SIZES = new Set(["auto", "1024x1024", "1536x1024", "1024x1536"]);

function methodNotAllowed(allow) {
  return new HttpError(405, "当前接口不支持此请求方法。", "method_not_allowed", { headers: { Allow: allow } });
}

function badPrompt() {
  return new HttpError(400, "请输入有效的提示词。", "invalid_prompt", { param: "prompt" });
}

function enforceSynchronous(fields) {
  // Zero partial images is the compatible no-preview setting; do not silently downgrade a streaming request.
  if (fields.stream !== undefined && fields.stream !== false) {
    throw new HttpError(400, "此接口为同步生图，不支持流式响应。", "unsupported_stream", { param: "stream" });
  }
  if (fields.partial_images !== undefined && fields.partial_images !== 0) {
    throw new HttpError(400, "此接口不支持阶段性图像，请使用最终结果。", "unsupported_partial_images", { param: "partial_images" });
  }
}

async function readGeneration(request, studio) {
  const type = mediaType(request);
  if (studio ? !["application/x-www-form-urlencoded", "multipart/form-data"].includes(type) : type !== "application/json") {
    throw new HttpError(415, studio ? "请使用工作台的生成表单。" : "请使用 application/json 提交请求。", "unsupported_media_type");
  }
  const raw = await readBytes(request, REQUEST_BYTES, new HttpError(413, "请求体不能超过 64 KiB。", "request_too_large"));
  if (!studio) {
    let fields;
    try {
      fields = parseJSON(raw);
    } catch {
      throw new HttpError(400, "请求体不是有效的 JSON。", "invalid_json");
    }
    if (!isRecord(fields) || typeof fields.prompt !== "string" || !fields.prompt.trim()) throw badPrompt();
    enforceSynchronous(fields);
    return { raw, fields };
  }

  let form;
  try {
    form = await new Response(raw, { headers: { "Content-Type": request.headers.get("Content-Type") } }).formData();
  } catch {
    throw new HttpError(400, "无法读取生图表单。", "invalid_form");
  }
  const values = new Map();
  for (const [name, value] of form) {
    if ((name !== "prompt" && name !== "size") || typeof value !== "string" || values.has(name)) {
      throw new HttpError(400, "生图表单只接受提示词和尺寸，不支持附件或重复参数。", "invalid_form");
    }
    values.set(name, value.trim());
  }
  const prompt = values.get("prompt");
  if (!prompt || prompt.length > 4000) {
    throw new HttpError(400, "请输入提示词，长度不能超过 4000。", "invalid_prompt");
  }
  const size = values.get("size");
  if (size && !UI_SIZES.has(size)) throw new HttpError(400, "请选择工作台提供的图像尺寸。", "invalid_size");
  return { fields: { prompt, n: 1, ...(size && { size }) } };
}

function settings(request, env, url) {
  if (request.method === "PUT") {
    requireOrigin(request, url, true);
    requireRole(request, env, "admin");
    throw new HttpError(405, "部署设置为只读，请在 Cloudflare 部署环境中更改。", "settings_read_only", { headers: { Allow: "GET" } });
  }
  if (request.method !== "GET") throw methodNotAllowed("GET");
  const publicState = { model: publicModel(env), edits_enabled: false };
  if (!request.headers.has("Authorization")) return json(publicState);
  requireOrigin(request, url);
  requireRole(request, env, "admin");
  return json({ ...publicState, mode: "compatible", source: "env", base_url: null, has_api_key: !!configuredKey(env) });
}

// For same-origin UI diagnostics only. Never echo caller-supplied headers or change the compatible JSON contract.
function withRequestId(response) {
  response.headers.set("X-Fooocus-Request-Id", crypto.randomUUID());
  return response;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const studio = pathname === "/generate";
    const api = pathname === "/v1" || pathname.startsWith("/v1/");
    const comic = pathname.startsWith("/api/comic/");
    try {
      if (pathname === "/api/settings") return settings(request, env, url);
      if (comic) return withRequestId(await handleComic(request, env, url));
      if (!["/generate", "/v1/images/generations", "/v1/images/edits"].includes(pathname)) {
        throw new HttpError(404, "找不到此接口。", "not_found");
      }
      if (request.method !== "POST") throw methodNotAllowed("POST");
      requireOrigin(request, url, studio);
      requireRole(request, env, "generation");
      if (pathname === "/v1/images/edits") {
        throw new HttpError(400, "当前工作台仅支持由文本生成图像，不支持图像编辑。", "unsupported_image_edits");
      }
      const provider = loadProvider(env, url, studio);
      const { raw, fields } = await readGeneration(request, studio);
      await limitRequest(env.GENERATION_LIMIT, "image-generation", "生图");
      const addModel = provider.model && !Object.hasOwn(fields, "model");
      if (addModel) fields.model = provider.model;
      if (studio && provider.responseFormat) fields.response_format = provider.responseFormat;
      const response = await requestImages(studio || addModel ? JSON.stringify(fields) : raw, provider,
        { studio, workerHost: url.hostname, secrets: secretsToProtect(env) });
      return studio ? withRequestId(response) : response;
    } catch (error) {
      const response = errorResponse(error, studio ? "studio" : api || comic ? "openai" : "plain");
      return studio || comic ? withRequestId(response) : response;
    }
  },
};
