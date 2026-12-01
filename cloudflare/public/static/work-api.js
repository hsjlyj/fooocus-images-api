import { generationFailure, withRequestDetails } from "./api-errors.js";
import { ComicError, mediaType, readBlob, readRaster } from "./comic-render.js";

const MiB = 1024 * 1024;
const NETWORK = "未收到完整的接口响应。";
const INVALID = "接口没有返回可用的长篇漫画数据。";
const UNKNOWN = "结果不明，可能已计费";
const MESSAGES = {
  invalid_work_request: "请求字段无效，请检查相关原文、页与角色造型。",
  invalid_work_proof: "审核证明与作品、已审稿、造型或原图不匹配，或令牌/部署配置已更换。旧画仍可读；请重新规划分镜或审核相应素材。",
  work_proof_expired: "审核证明已过期。旧画仍可读；请重新规划分镜或审核相应素材。",
  invalid_work_ticket: "短票无效或不匹配，请用原审核证明续签。",
  work_ticket_expired: "短票已过期，请用原审核证明续签。",
  work_reference_required: "此格缺少对应角色及造型的已审参考图；不会切换为文生图。",
  invalid_work_reference: "参考图字节、作品范围、人物或造型版本不匹配；请选择对应已审原图。",
  work_reference_disabled: "本部署未启用单图编辑参考模式。旧参考图仍可查看。",
  invalid_work_outline: "文本模型未返回有效的章纲和交接草案。可检查模型或缩小场景范围。",
  invalid_comic_plan: "文本模型未返回有效的分镜，请检查原文范围或模型设置。",
  invalid_comic_edit: "分镜校验未通过。请检查标题、故事线、角色、造型、镜头及对白。",
  invalid_novel: "请为本次请求选择有内容且不超过 1800 字的原文范围。",
  invalid_previous: "已审前情不得超过 1800 字或含控制字符。",
  invalid_comic_style: "请选择部署提供的漫画画风。",
  sensitive_novel: "原文、分镜或角色资料中不能包含访问令牌或密钥。",
  too_many_characters: "此页登场角色超过六位，请缩小原文范围。",
  text_model_not_configured: "漫画文本服务未正确配置，请联系管理员。",
  comic_image_not_configured: "漫画图像服务模式或尺寸未正确配置，请联系管理员。",
  text_upstream_timeout: "文本服务响应超时。",
  text_upstream_rate_limited: "文本服务请求过多或额度不足。",
  text_upstream_unavailable: "未收到文本服务的有效响应，请联系管理员检查服务与配置。",
  text_response_too_large: "文本服务响应超过允许大小。",
  request_too_large: "漫画请求或参考图超过大小限制。",
  unsupported_media_type: "请求格式无效，请刷新漫画页后再试。",
};
const REJECTED = new Set([
  "invalid_api_key", "authorization_not_configured", "origin_forbidden", "https_required", "method_not_allowed", "not_found",
  "rate_limited", "rate_limit_unavailable", "upstream_not_configured", "upstream_rejected_request", "upstream_rate_limited",
  "invalid_work_request", "invalid_work_proof", "work_proof_expired", "invalid_work_ticket", "work_ticket_expired",
  "work_reference_required", "invalid_work_reference", "work_reference_disabled", "invalid_comic_edit", "invalid_novel",
  "invalid_previous", "invalid_comic_style", "sensitive_novel", "text_model_not_configured", "comic_image_not_configured",
  "text_upstream_rate_limited", "request_too_large", "unsupported_media_type",
]);

function issue(message, response, uncertain = true) {
  const error = new ComicError(withRequestDetails(message, response));
  error.uncertain = uncertain;
  return error;
}

async function parseJSON(response, limit = 128 * 1024) {
  if (mediaType(response) !== "application/json") {
    void response.body?.cancel().catch(() => {});
    throw issue(INVALID, response);
  }
  try {
    return JSON.parse(await (await readBlob(response, limit, INVALID)).text());
  } catch {
    throw issue(INVALID, response);
  }
}

async function request(path, signal, body, token, image = false) {
  const headers = { Accept: image ? "image/png, image/jpeg, image/webp" : "application/json" };
  const method = body === undefined ? "GET" : "POST";
  if (method === "POST") {
    if (typeof token !== "string" || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw issue("请填写有效的生图访问令牌。", null, false);
    headers.Authorization = `Bearer ${token}`;
    headers["X-Fooocus-Request"] = "1";
    if (!(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(body);
    }
  }
  let response;
  try {
    response = await fetch(`/api/comic/${path}`, { method, headers, body, signal, credentials: "omit", cache: "no-store", redirect: "error" });
  } catch {
    throw issue(NETWORK);
  }
  if (!response.ok) {
    const value = await parseJSON(response, 8 * 1024).catch(() => null);
    const code = value?.error?.code;
    const message = generationFailure(code) ?? (Object.hasOwn(MESSAGES, code) ? MESSAGES[code] : "请求未能完成，请检查接口状态。");
    throw issue(message, response, !REJECTED.has(code));
  }
  return response;
}

export async function workOptions(signal) {
  return parseJSON(await request("options", signal));
}

export async function workJSON(action, body, token, signal) {
  return parseJSON(await request(`work-${action}`, signal, body, token));
}

export async function workImage(action, body, token, signal, reference = false) {
  const response = await request(`work-${action}`, signal, body, token, true);
  try {
    const { blob, bitmap } = await readRaster(response, reference ? 1000 : 1600, (reference ? 8 : 16) * MiB);
    return { blob, bitmap, proof: response.headers.get("X-Comic-Reference-Candidate") };
  } catch (error) {
    throw issue(error instanceof ComicError ? error.message : INVALID, response);
  }
}

export function workForm(fields) {
  const form = new FormData();
  for (const [name, value] of Object.entries(fields)) {
    if (name === "reference") form.set(name, value, "reference");
    else form.set(name, name === "spec" ? JSON.stringify(value) : String(value));
  }
  return form;
}

export function attempting() {
  return { state: "sending", at: Date.now(), message: "" };
}

export function attemptResult(error) {
  return error ? { state: error.uncertain === false ? "failed" : "unknown", at: Date.now(),
    message: error instanceof Error ? [...error.message].slice(0, 240).join("") : NETWORK }
    : { state: "done", at: Date.now(), message: "" };
}

export function attemptText(attempt) {
  if (!attempt) return "";
  if (attempt.state === "done") return "上次请求已完成";
  const label = attempt.state === "unknown" || attempt.state === "sending" ? UNKNOWN : "上次请求未完成";
  return `${label}${attempt.message ? `：${attempt.message}` : ""}`;
}

export function mayRetry(attempt) {
  return !["unknown", "sending"].includes(attempt?.state)
    || window.confirm(`上次请求${UNKNOWN}。应用不会自动重发；是否由你明确提交一次新尝试？`);
}
