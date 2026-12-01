import { exactFields } from "./comic-plan.js";
import { comicStyle } from "./comic-styles.js";
import { HttpError, parseJSON } from "./http.js";

export const MAX_TICKET_LENGTH = 32 * 1024;
const TICKET_LIFETIME = 2 * 60 * 60 * 1000;
const WORK_PROOF_LIFETIME = 365 * 24 * 60 * 60 * 1000;
const DETACHED = /^(\d{13})\.([A-Za-z0-9_-]{43})$/;
const TICKET = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const MAC = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL = { alphabet: "base64url" };
const encoder = new TextEncoder();
const encode = (value) => new Uint8Array(value).toBase64({ ...BASE64URL, omitPadding: true });

// Capabilities are scoped to origin/deployment, stage and expiry; no server-side session is required.
export function comicKey({ text, image, mode }, origin) {
  const context = ["fooocus-comic-v2", origin, text.endpoint, text.model, text.key,
    image.endpoint, image.model, image.key, image.size, image.responseFormat, mode];
  return hmacKey(context);
}

function hmacKey(context) {
  return crypto.subtle.importKey("raw", encoder.encode(JSON.stringify(context)), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export function comicWorkKey({ text, image, mode }, origin, generationToken) {
  return hmacKey(["fooocus-comic-work-v1", origin, generationToken, text.endpoint, text.model, text.key, text.timeoutMs,
    image.endpoint, image.model, image.key, image.size, image.responseFormat, image.timeoutMs, [...image.resultHosts].sort(), mode]);
}

function invalidWorkProof() {
  return new HttpError(409, "保存的审核证明无效：作品、已审稿、造型或参考图不匹配，或站点令牌/部署配置已更换。旧画仍可阅读，请重新规划或审核相应素材。", "invalid_work_proof");
}

export async function sealWork(key, purpose, fields) {
  const expires = Date.now() + WORK_PROOF_LIFETIME;
  return `${expires}.${await sign(key, `work-proof:v1:${purpose}`, expires, fields)}`;
}

export async function checkWorkSeal(key, purpose, proof, fields) {
  const parts = typeof proof === "string" && proof.length === 57 ? DETACHED.exec(proof) : null;
  if (!parts || !await verify(key, parts[2], `work-proof:v1:${purpose}`, Number(parts[1]), fields)) throw invalidWorkProof();
  if (Number(parts[1]) <= Date.now()) {
    throw new HttpError(409, "保存的审核证明已过期；旧画仍可阅读，请重新规划或审核相应素材。", "work_proof_expired");
  }
}

export async function mintWorkTicket(key, purpose, claims) {
  const payload = encode(encoder.encode(JSON.stringify({ version: 1, expires: Date.now() + TICKET_LIFETIME, claims })));
  if (payload.length + 44 > MAX_TICKET_LENGTH) throw new HttpError(413, "此页凭证超过大小限制。", "request_too_large");
  return `${payload}.${await sign(key, `work-ticket:v1:${purpose}`, payload)}`;
}

export async function readWorkTicket(key, purpose, ticket) {
  const invalid = () => new HttpError(409, "短票无效或范围不符；请用原审核证明为当前稿件及参考图续签。", "invalid_work_ticket");
  const parts = typeof ticket === "string" && ticket.length <= MAX_TICKET_LENGTH ? TICKET.exec(ticket) : null;
  if (!parts || !await verify(key, parts[2], `work-ticket:v1:${purpose}`, parts[1])) throw invalid();
  let payload;
  try {
    payload = parseJSON(Uint8Array.fromBase64(parts[1], BASE64URL));
  } catch {
    throw invalid();
  }
  if (!exactFields(payload, ["version", "expires", "claims"]) || payload.version !== 1 || !Number.isSafeInteger(payload.expires)) throw invalid();
  if (payload.expires <= Date.now()) throw new HttpError(409, "绘制短票已过期；请用原审核证明续签。", "work_ticket_expired");
  return payload.claims;
}

function macInput(purpose, ...parts) {
  return encoder.encode(JSON.stringify([purpose, ...parts]));
}

async function sign(key, purpose, ...parts) {
  return encode(await crypto.subtle.sign("HMAC", key, macInput(purpose, ...parts)));
}

async function verify(key, mac, purpose, ...parts) {
  if (typeof mac !== "string" || !MAC.test(mac)) return false;
  const bytes = Uint8Array.fromBase64(mac, BASE64URL);
  return encode(bytes) === mac && crypto.subtle.verify("HMAC", key, bytes, macInput(purpose, ...parts));
}

export async function issueTicket(plan, key, stage = "draft", expires = Date.now() + TICKET_LIFETIME) {
  const payload = encode(encoder.encode(JSON.stringify({ expires, plan })));
  return `${payload}.${await sign(key, stage, payload)}`;
}

function invalidTicket() {
  return new HttpError(400, "分镜凭证无效或部署设置已更改，请重新生成分镜。", "invalid_comic_ticket");
}

export async function openTicket(ticket, key, stage) {
  const parts = typeof ticket === "string" && ticket.length <= MAX_TICKET_LENGTH ? TICKET.exec(ticket) : null;
  if (!parts || !await verify(key, parts[2], stage, parts[1])) {
    if (stage === "render" && parts && await verify(key, parts[2], "draft", parts[1])) {
      throw new HttpError(409, "请先确认编辑后的分镜，再绘制参考图或分格。", "comic_approval_required");
    }
    throw invalidTicket();
  }
  let payload;
  try {
    payload = parseJSON(Uint8Array.fromBase64(parts[1], BASE64URL));
  } catch {
    throw invalidTicket();
  }
  if (!exactFields(payload, ["expires", "plan"]) || !Number.isSafeInteger(payload.expires)
      || payload.plan?.version !== 2 || !comicStyle(payload.plan.styleId)) throw invalidTicket();
  if (payload.expires <= Date.now()) {
    throw new HttpError(409, "分镜已超过两小时有效期；已完成画面仍可查看，请重新生成分镜后再请求生图。", "comic_ticket_expired");
  }
  return payload;
}

export async function referenceDigest(bytes) {
  return encode(await crypto.subtle.digest("SHA-256", bytes));
}

export function signReference(ticket, digest, key, stage) {
  return sign(key, stage, ticket, digest);
}

export function verifyReference(ticket, digest, proof, key, stage) {
  return verify(key, proof, stage, ticket, digest);
}
