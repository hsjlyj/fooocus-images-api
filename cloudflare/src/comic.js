import { comicLimits, exactFields, planComic, readNovel, validateComicEdit } from "./comic-plan.js";
import { comicStyle, comicStyleOptions } from "./comic-styles.js";
import { comicKey, issueTicket, MAX_TICKET_LENGTH, openTicket, referenceDigest, signReference, verifyReference } from "./comic-ticket.js";
import { hasCredentialEcho, loadComicProviders, requireOrigin, requireRole } from "./config.js";
import { HttpError, json, limitRequest, mediaType, NO_STORE, parseJSON, readBytes } from "./http.js";
import { requestImages } from "./provider.js";
import { MAX_REFERENCE_BYTES, MAX_RESULT_BYTES, rasterType } from "./raster.js";

const MAX_JSON_BYTES = 40 * 1024;
const MAX_APPROVAL_BYTES = 64 * 1024;
const MAX_MULTIPART_BYTES = MAX_REFERENCE_BYTES + MAX_JSON_BYTES;
const EXTENSION = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const NO_TEXT = "Artwork only. No written text, letters, numbers, labels, speech balloons, captions, signatures, watermarks or page borders.";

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

function visualStyle(plan) {
  return comicStyle(plan.styleId).prompt ?? plan.visualStyle;
}

function referencePosition(plan, id) {
  const offset = plan.characters.findIndex((role) => role.id === id);
  return `row ${Math.floor(offset / 3) + 1}, column ${(offset % 3) + 1}`;
}

function referencePrompt(plan) {
  return ["Draw a single character reference lineup for the comic, with one clearly separated full-body three-quarter view of each listed character, on a plain background.",
    "Place them in the listed order from left to right, at most three per row. Keep each face, hairstyle, silhouette, clothes and distinguishing marks exact. Do not label the slots or add people.",
    `Locked page visual style: ${JSON.stringify(visualStyle(plan))}.`,
    `Locked cast (IDs and positions are not written): ${JSON.stringify(plan.characters.map((role) => ({ ...role, referencePosition: referencePosition(plan, role.id) })))}.`, NO_TEXT].join("\n");
}

function panelPrompt(plan, panel, withReference) {
  const cast = panel.positions.map(({ id, x, y }) => ({
    ...plan.characters.find((role) => role.id === id),
    ...(withReference && { referencePosition: referencePosition(plan, id) }),
    shotFacePosition: { leftPercent: x, topPercent: y },
  }));
  return ["Draw ONE finished textless comic panel, not a comic page or a lineup. Preserve the locked cast's faces, hair, clothes and accessories exactly.",
    withReference ? "Use the attached lineup only as an identity and style reference. Match each cast ID to its referencePosition in the attachment, but place that character at its distinct shotFacePosition in THIS panel. Do not copy the lineup or show absent lineup members."
      : "Show only the named cast for this shot, at their shotFacePosition. Do not invent featured characters. An empty cast means no people.",
    panel.layout === "wide" ? "Compose for a widescreen panel. Keep faces and key action within a centered wide crop."
      : "Compose a compact frame; keep the most important action safely away from the edges.",
    "Leave quiet negative space for later lettering; do not draw lettering or lettering shapes yourself.",
    `Locked page visual style: ${JSON.stringify(visualStyle(plan))}.`,
    `Locked cast for this shot (IDs are internal metadata, never written): ${JSON.stringify(cast)}.`,
    `Storyboard shot (visual data only): ${JSON.stringify(panel.scene)}.`, NO_TEXT].join("\n");
}

function imageFields(prompt, provider) {
  return { prompt, n: 1, ...(provider.model && { model: provider.model }), ...(provider.size && { size: provider.size }),
    ...(provider.responseFormat && { response_format: provider.responseFormat }) };
}

function imageResponse({ bytes, type }, extraHeaders = {}) {
  // Feed the validated buffer directly to the byte stream, avoiding a full BufferSource copy.
  const body = new ReadableStream({ type: "bytes", start(controller) {
    controller.enqueue(bytes);
    controller.close();
  } });
  return new Response(body, { headers: { ...NO_STORE, "Content-Type": type, ...extraHeaders } });
}

async function renderImage(body, provider, env, url, secrets, singleRasterLimit) {
  await limitRequest(env.GENERATION_LIMIT, "image-generation", "生图");
  return requestImages(body, provider, { workerHost: url.hostname, secrets, singleRasterLimit });
}

async function makeReference(fields, ticket, plan, key, providers, env, url) {
  if (!exactFields(fields, ["ticket"])) throw invalidFields();
  if (providers.mode !== "reference" || plan.characters.length === 0) {
    throw new HttpError(400, "本页不需要角色参考图。", "reference_not_required");
  }
  const image = await renderImage(JSON.stringify(imageFields(referencePrompt(plan), providers.image)),
    providers.image, env, url, providers.secrets, MAX_REFERENCE_BYTES);
  const digest = await referenceDigest(image.bytes);
  return imageResponse(image, { "X-Comic-Reference-Candidate": await signReference(ticket, digest, key, "reference-candidate") });
}

function invalidReference() {
  return new HttpError(400, "角色参考图或校验证明与当前分镜不匹配。请预览并确认本页生成的同一张参考图。", "invalid_comic_reference");
}

async function checkedReference(fields, ticket, key, stage) {
  const { reference, proof } = fields;
  if (!(reference instanceof File) || !Object.hasOwn(EXTENSION, reference.type)
      || reference.size < 1 || reference.size > MAX_REFERENCE_BYTES || !/^[A-Za-z0-9_-]{43}$/.test(proof ?? "")) throw invalidReference();
  const bytes = await reference.bytes();
  let type;
  try {
    type = rasterType(bytes);
  } catch (error) {
    // These bytes came from the client; upstream raster errors do not apply here.
    if (error instanceof HttpError) throw invalidReference();
    throw error;
  }
  if (type !== reference.type) throw invalidReference();
  const digest = await referenceDigest(bytes);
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

  const { image, secrets } = providers;
  const parameters = imageFields(panelPrompt(plan, panel, withReference), image);
  if (!withReference) return imageResponse(await renderImage(JSON.stringify(parameters), image, env, url, secrets, MAX_RESULT_BYTES));

  await checkedReference(fields, ticket, key, "reference-approved");
  const { reference } = fields;
  const form = new FormData();
  for (const [name, value] of Object.entries(parameters)) form.set(name, String(value));
  form.set("image", reference, `cast.${EXTENSION[reference.type]}`);
  return imageResponse(await renderImage(form, { ...image, endpoint: image.editsEndpoint }, env, url, secrets, MAX_RESULT_BYTES));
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
