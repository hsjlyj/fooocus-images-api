import { checkedReferenceDigest, imageResponse, panelPrompt, referencePrompt, renderComicArt } from "./comic-art.js";
import { handleComicWork, isWorkAction } from "./comic-work.js";
import { comicLimits, exactFields, planComic, readNovel, validateComicEdit } from "./comic-plan.js";
import { comicStyle, comicStyleOptions } from "./comic-styles.js";
import { comicKey, issueTicket, MAX_TICKET_LENGTH, openTicket, referenceDigest, signReference, verifyReference } from "./comic-ticket.js";
import { hasCredentialEcho, loadComicProviders, requireOrigin, requireRole } from "./config.js";
import { HttpError, json, limitRequest, mediaType, parseJSON, readBytes } from "./http.js";
import { MAX_REFERENCE_BYTES, MAX_RESULT_BYTES } from "./raster.js";

const MAX_JSON_BYTES = 40 * 1024;
const MAX_APPROVAL_BYTES = 64 * 1024;
const MAX_MULTIPART_BYTES = MAX_REFERENCE_BYTES + MAX_JSON_BYTES;

function invalidFields() {
  return new HttpError(400, "漫画请求的字段无效，请重新打开漫画页面后重试。", "invalid_comic_request");
}

function requireMethod(request, method) {
  if (request.method !== method) {
    throw new HttpError(405, "当前接口不支持此请求方法。", "method_not_allowed", { headers: { Allow: method } });
  }
}

async function readFields(request, action) {
  const type = mediaType(request);
  const multipart = (action === "panel" || action === "approve-reference") && type === "multipart/form-data";
  if (!multipart && type !== "application/json") {
    throw new HttpError(415, "请使用工作台的漫画页面提交请求。", "unsupported_media_type");
  }
  const size = multipart ? MAX_MULTIPART_BYTES : action === "approve" ? MAX_APPROVAL_BYTES : MAX_JSON_BYTES;
  const raw = await readBytes(request, size, new HttpError(413, "漫画请求或参考图超过大小限制。", "request_too_large"));
  try {
    if (!multipart) return parseJSON(raw);
    const form = await new Response(raw, { headers: { "Content-Type": request.headers.get("Content-Type") } }).formData();
    const fields = Object.create(null);
    const keys = action === "panel" ? ["ticket", "index", "reference", "proof"] : ["ticket", "reference", "proof"];
    for (const [field, value] of form) {
      if (!keys.includes(field) || Object.hasOwn(fields, field)) throw invalidFields();
      fields[field] = value;
    }
    if (!exactFields(fields, keys) || !(fields.reference instanceof File)) throw invalidFields();
    if (action === "approve-reference") return fields;
    if (typeof fields.index !== "string" || !/^[1-5]$/.test(fields.index)) throw invalidFields();
    return { ...fields, index: Number(fields.index) };
  } catch {
    throw invalidFields();
  }
}

async function makeReference(fields, ticket, plan, key, providers, env, url) {
  if (!exactFields(fields, ["ticket"])) throw invalidFields();
  if (providers.mode !== "reference" || plan.characters.length === 0) {
    throw new HttpError(400, "本页不需要角色参考图。", "reference_not_required");
  }
  const image = await renderComicArt(referencePrompt(plan), providers, env, url, MAX_REFERENCE_BYTES);
  const digest = await referenceDigest(image.bytes);
  return imageResponse(image, { "X-Comic-Reference-Candidate": await signReference(ticket, digest, key, "reference-candidate") });
}

function invalidReference() {
  return new HttpError(400, "角色参考图或校验证明与当前分镜不匹配。请预览并确认本页生成的同一张参考图。", "invalid_comic_reference");
}

async function checkedReference(fields, ticket, key, stage) {
  const { reference, proof } = fields;
  if (!/^[A-Za-z0-9_-]{43}$/.test(proof ?? "")) throw invalidReference();
  const digest = await checkedReferenceDigest(reference, MAX_REFERENCE_BYTES, invalidReference);
  if (!await verifyReference(ticket, digest, proof, key, stage)) throw invalidReference();
  return digest;
}

async function approveReference(fields, ticket, plan, key, { mode }) {
  if (!exactFields(fields, ["ticket", "reference", "proof"])) throw invalidFields();
  if (mode !== "reference" || !plan.characters.length) {
    throw new HttpError(400, "本页不需要角色参考图。", "reference_not_required");
  }
  const digest = await checkedReference(fields, ticket, key, "reference-candidate");
  return json({ proof: await signReference(ticket, digest, key, "reference-approved") });
}

async function renderPanel(fields, ticket, plan, key, providers, env, url) {
  const hasReference = exactFields(fields, ["ticket", "index", "reference", "proof"]);
  if ((!hasReference && !exactFields(fields, ["ticket", "index"])) || !Number.isInteger(fields.index)
      || fields.index < 1 || fields.index > plan.panels.length) throw invalidFields();
  const panel = plan.panels[fields.index - 1];
  const withReference = providers.mode === "reference" && panel.characters.length > 0;
  if (withReference && !hasReference) {
    throw new HttpError(400, "此格需要本页的角色参考图。请先生成并确认参考图。", "comic_reference_required");
  }
  if (!withReference && hasReference) throw invalidFields();

  if (withReference) await checkedReference(fields, ticket, key, "reference-approved");
  return imageResponse(await renderComicArt(panelPrompt(plan, panel, withReference), providers,
    env, url, MAX_RESULT_BYTES, fields.reference));
}

function publicOptions(env, url) {
  let mode = null;
  try {
    ({ mode } = loadComicProviders(env, url));
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }
  return json({ enabled: mode !== null, mode, styles: comicStyleOptions, limits: comicLimits });
}

export async function handleComic(request, env, url) {
  const action = url.pathname.slice("/api/comic/".length);
  if (action === "options") {
    requireMethod(request, "GET");
    return publicOptions(env, url);
  }
  if (isWorkAction(action)) {
    requireMethod(request, "POST");
    requireOrigin(request, url, true);
    requireRole(request, env, "generation");
    return handleComicWork(request, env, url, action, loadComicProviders(env, url));
  }
  if (!["plan", "approve", "reference", "approve-reference", "panel"].includes(action)) throw new HttpError(404, "找不到此接口。", "not_found");
  requireMethod(request, "POST");
  requireOrigin(request, url, true);
  requireRole(request, env, "generation");
  const providers = loadComicProviders(env, url);
  const fields = await readFields(request, action);
  if (action === "plan") {
    if (!exactFields(fields, ["novel", ...["style", "previous"].filter((field) => Object.hasOwn(fields ?? {}, field))])) throw invalidFields();
    const preset = comicStyle(Object.hasOwn(fields, "style") ? fields.style : "auto");
    if (!preset) throw new HttpError(400, "请选择页面提供的漫画风格。", "invalid_comic_style");
    const novel = readNovel(fields.novel);
    const previous = Object.hasOwn(fields, "previous") ? readNovel(fields.previous, true) : "";
    if (hasCredentialEcho([novel, previous], providers.secrets)) {
      throw new HttpError(400, "小说或前文中不能包含访问令牌或密钥，请先移除。", "sensitive_novel");
    }
    await limitRequest(env.COMIC_PLAN_LIMIT, "comic-plan", "分镜规划");
    const plan = await planComic(novel, preset, providers.text, providers.secrets, previous);
    const ticket = await issueTicket(plan, await comicKey(providers, url.origin));
    return json({ plan, ticket, mode: providers.mode });
  }
  const ticket = fields?.ticket;
  if (typeof ticket !== "string" || ticket.length > MAX_TICKET_LENGTH) throw invalidFields();
  const key = await comicKey(providers, url.origin);
  if (action === "approve") {
    if (!exactFields(fields, ["ticket", "plan"])) throw invalidFields();
    const { plan: original, expires } = await openTicket(ticket, key, "draft");
    const plan = validateComicEdit(fields.plan, original);
    if (hasCredentialEcho(fields.plan, providers.secrets) || hasCredentialEcho(plan, providers.secrets)) {
      throw new HttpError(400, "分镜中不能包含访问令牌或密钥，请先移除。", "sensitive_novel");
    }
    return json({ plan, ticket: await issueTicket(plan, key, "render", expires) });
  }
  const { plan } = await openTicket(ticket, key, "render");
  if (action === "reference") return makeReference(fields, ticket, plan, key, providers, env, url);
  if (action === "approve-reference") return approveReference(fields, ticket, plan, key, providers);
  return renderPanel(fields, ticket, plan, key, providers, env, url);
}
