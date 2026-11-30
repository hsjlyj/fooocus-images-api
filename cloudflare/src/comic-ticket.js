import { exactFields } from "./comic-plan.js";
import { comicStyle } from "./comic-styles.js";
import { HttpError, parseJSON } from "./http.js";

export const MAX_TICKET_LENGTH = 32 * 1024;
const TICKET_LIFETIME = 2 * 60 * 60 * 1000;
const TICKET = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})$/;
const MAC = /^[A-Za-z0-9_-]{43}$/;
const BASE64URL = { alphabet: "base64url" };
const encoder = new TextEncoder();
const encode = (value) => new Uint8Array(value).toBase64({ ...BASE64URL, omitPadding: true });

// The browser gets only an authenticated storyboard and proof; neither operation exposes key material.
// Bind to this origin and deployment's model/capability settings. No database or session binding is needed.
export function comicKey({ text, image, mode }, origin) {
  const context = ["fooocus-comic-v1", origin, text.endpoint, text.model, text.key,
    image.endpoint, image.model, image.key, image.size, image.responseFormat, mode];
  return crypto.subtle.importKey("raw", encoder.encode(JSON.stringify(context)), { name: "HMAC", hash: "SHA-256" },
    false, ["sign", "verify"]);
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

export async function issueTicket(plan, key) {
  const payload = encode(encoder.encode(JSON.stringify({ expires: Date.now() + TICKET_LIFETIME, plan })));
  return `${payload}.${await sign(key, "plan", payload)}`;
}

function invalidTicket() {
  return new HttpError(400, "分镜凭证无效或部署设置已更改，请重新生成分镜。", "invalid_comic_ticket");
}

export async function openTicket(ticket, key) {
  const parts = typeof ticket === "string" && ticket.length <= MAX_TICKET_LENGTH ? TICKET.exec(ticket) : null;
  if (!parts || !await verify(key, parts[2], "plan", parts[1])) throw invalidTicket();
  let payload;
  try {
    payload = parseJSON(Uint8Array.fromBase64(parts[1], BASE64URL));
  } catch {
    throw invalidTicket();
  }
  if (!exactFields(payload, ["expires", "plan"]) || !Number.isSafeInteger(payload.expires)
      || payload.plan?.version !== 1 || !comicStyle(payload.plan.styleId)) throw invalidTicket();
  if (payload.expires <= Date.now()) {
    throw new HttpError(409, "分镜已超过两小时有效期；已完成画面仍可查看，请重新生成分镜后再请求生图。", "comic_ticket_expired");
  }
  return payload.plan;
}

export async function signReference(ticket, bytes, key) {
  const digest = encode(await crypto.subtle.digest("SHA-256", bytes));
  return sign(key, "reference", ticket, digest);
}

export async function verifyReference(ticket, bytes, proof, key) {
  if (typeof proof !== "string" || !MAC.test(proof)) return false;
  const digest = encode(await crypto.subtle.digest("SHA-256", bytes));
  return verify(key, proof, "reference", ticket, digest);
}
