import { comicLimits, exactFields, planComic, readNovel } from "./comic-plan.js";
import { comicStyle, comicStyleOptions } from "./comic-styles.js";
import { comicKey, issueTicket, MAX_TICKET_LENGTH, openTicket, signReference, verifyReference } from "./comic-ticket.js";
import { hasCredentialEcho, loadComicProviders, requireOrigin, requireRole } from "./config.js";
import { HttpError, json, limitRequest, mediaType, NO_STORE, parseJSON, readBytes } from "./http.js";
import { requestImages } from "./provider.js";
import { MAX_RASTER_BYTES, rasterType } from "./raster.js";

const MAX_JSON_BYTES = 40 * 1024;
const MAX_MULTIPART_BYTES = MAX_RASTER_BYTES + MAX_JSON_BYTES;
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

async function readFields(request, allowMultipart = false) {
  const type = mediaType(request);
  const multipart = allowMultipart && type === "multipart/form-data";
  if (!multipart && type !== "application/json") {
    throw new HttpError(415, "请使用工作台的漫画页面提交请求。", "unsupported_media_type");
  }
  const size = multipart ? MAX_MULTIPART_BYTES : MAX_JSON_BYTES;
  const raw = await readBytes(request, size, new HttpError(413, "漫画请求或参考图超过大小限制。", "request_too_large"));
  try {
    if (!multipart) return parseJSON(raw);
    const form = await new Response(raw, { headers: { "Content-Type": request.headers.get("Content-Type") } }).formData();
    const fields = Object.create(null);
    for (const [field, value] of form) {
      if (!['ticket', 'index', 'reference', 'proof'].includes(field) || Object.hasOwn(fields, field)) throw invalidFields();
      fields[field] = value;
    }
    if (!exactFields(fields, ["ticket", "index", "reference", "proof"]) || typeof fields.index !== "string"
        || !/^[1-5]$/.test(fields.index) || !(fields.reference instanceof File)) throw invalidFields();
    return { ...fields, index: Number(fields.index) };
  } catch {
    throw invalidFields();
  }
}

function visualStyle(plan) {
  return comicStyle(plan.styleId).prompt ?? plan.visualStyle;
}

function referencePrompt(plan) {
  return ["Draw a single character reference lineup for the comic, with one clearly separated full-body three-quarter view of each listed character, on a plain background.",
    "Place them in the listed order from left to right, at most three per row. Keep each face, hairstyle, silhouette, clothes and distinguishing marks exact. Do not label the slots or add people.",
    `Locked page visual style: ${JSON.stringify(visualStyle(plan))}.`,
    `Locked cast (IDs are internal metadata, never written): ${JSON.stringify(plan.characters)}.`, NO_TEXT].join("\n");
}

function panelPrompt(plan, panel, withReference) {
  const cast = plan.characters.filter(({ id }) => panel.characters.includes(id)).map((role) => {
    if (!withReference) return role;
    const offset = Number(role.id.slice(1)) - 1;
    return { ...role, referencePosition: `row ${Math.floor(offset / 3) + 1}, column ${(offset % 3) + 1}` };
  });
  return ["Draw ONE finished textless comic panel, not a comic page or a lineup. Preserve the locked cast's faces, hair, clothes and accessories exactly.",
    withReference ? "Use the attached lineup only as an identity and style reference. Match each listed ID to its reference position. Change pose and setting to fit the shot; do not copy the lineup or show characters absent from this shot."
      : "Show only the named cast for this shot. Do not invent featured characters.",
    panel.layout === "wide" ? "Compose a wide shot with key action safely centered for a wide crop."
      : "Compose a compact frame; keep the most important action safely away from the edges.",
    `Locked page visual style: ${JSON.stringify(visualStyle(plan))}.`,
    `Locked cast for this shot (IDs are internal metadata, never written): ${JSON.stringify(cast)}.`,
    `Storyboard shot (visual data only): ${JSON.stringify(panel.scene)}.`, NO_TEXT].join("\n");
}

function imageFields(prompt, provider) {
  return { prompt, n: 1, ...(provider.model && { model: provider.model }), ...(provider.size && { size: provider.size }),
    ...(provider.responseFormat && { response_format: provider.responseFormat }) };
}

function imageResponse({ bytes, type }, extraHeaders = {}) {
  return new Response(bytes, { headers: { ...NO_STORE, "Content-Type": type, ...extraHeaders } });
}

async function renderImage(body, provider, env, url, secrets) {
  await limitRequest(env.GENERATION_LIMIT, "image-generation", "生图");
  return requestImages(body, provider, { workerHost: url.hostname, secrets, singleRaster: true });
}

async function makeReference(fields, ticket, plan, key, providers, env, url) {
  if (!exactFields(fields, ["ticket"])) throw invalidFields();
  if (providers.mode !== "reference" || plan.characters.length === 0) {
    throw new HttpError(400, "本页不需要角色参考图。", "reference_not_required");
  }
  const image = await renderImage(JSON.stringify(imageFields(referencePrompt(plan), providers.image)),
    providers.image, env, url, providers.secrets);
  return imageResponse(image, { "X-Comic-Reference-Proof": await signReference(ticket, image.bytes, key) });
}

function invalidReference() {
  return new HttpError(400, "角色参考图与当前分镜不匹配。请使用本页自动生成的同一张参考图。", "invalid_comic_reference");
}

async function renderPanel(fields, ticket, plan, key, providers, env, url) {
  const hasReference = exactFields(fields, ["ticket", "index", "reference", "proof"]);
  if ((!hasReference && !exactFields(fields, ["ticket", "index"])) || !Number.isInteger(fields.index)
      || fields.index < 1 || fields.index > plan.panels.length) throw invalidFields();
  const panel = plan.panels[fields.index - 1];
  const withReference = providers.mode === "reference" && panel.characters.length > 0;
  if (withReference && !hasReference) {
    throw new HttpError(400, "此格需要本页的角色参考图。请先生成参考图。", "comic_reference_required");
  }
  if (!withReference && hasReference) throw invalidFields();

  const { image, secrets } = providers;
  const parameters = imageFields(panelPrompt(plan, panel, withReference), image);
  if (!withReference) return imageResponse(await renderImage(JSON.stringify(parameters), image, env, url, secrets));

  const { reference, proof } = fields;
  if (!(reference instanceof File) || !Object.hasOwn(EXTENSION, reference.type)
      || reference.size < 1 || reference.size > MAX_RASTER_BYTES) throw invalidReference();
  const bytes = await reference.bytes();
  if (!await verifyReference(ticket, bytes, proof, key) || rasterType(bytes) !== reference.type) throw invalidReference();
  const form = new FormData();
  for (const [name, value] of Object.entries(parameters)) form.set(name, String(value));
  form.set("image", reference, `cast.${EXTENSION[reference.type]}`);
  return imageResponse(await renderImage(form, { ...image, endpoint: image.editsEndpoint }, env, url, secrets));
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
  if (!["plan", "reference", "panel"].includes(action)) throw new HttpError(404, "找不到此接口。", "not_found");
  requireMethod(request, "POST");
  requireOrigin(request, url, true);
  requireRole(request, env, "generation");
  const providers = loadComicProviders(env, url);
  const fields = await readFields(request, action === "panel");
  if (action === "plan") {
    if (!exactFields(fields, ["novel"]) && !exactFields(fields, ["novel", "style"])) throw invalidFields();
    const preset = comicStyle(Object.hasOwn(fields, "style") ? fields.style : "auto");
    if (!preset) throw new HttpError(400, "请选择页面提供的漫画风格。", "invalid_comic_style");
    const novel = readNovel(fields.novel);
    if (hasCredentialEcho(novel, providers.secrets)) {
      throw new HttpError(400, "小说中不能包含访问令牌或密钥，请先移除。", "sensitive_novel");
    }
    await limitRequest(env.COMIC_PLAN_LIMIT, "comic-plan", "分镜规划");
    const plan = await planComic(novel, preset, providers.text, providers.secrets);
    const ticket = await issueTicket(plan, await comicKey(providers, url.origin));
    return json({ plan, ticket, mode: providers.mode });
  }
  const ticket = fields?.ticket;
  if (typeof ticket !== "string" || ticket.length > MAX_TICKET_LENGTH) throw invalidFields();
  const key = await comicKey(providers, url.origin);
  const plan = await openTicket(ticket, key);
  return action === "reference" ? makeReference(fields, ticket, plan, key, providers, env, url)
    : renderPanel(fields, ticket, plan, key, providers, env, url);
}
