import { comicStyle } from "./comic-styles.js";
import { limitRequest, NO_STORE } from "./http.js";
import { requestImages } from "./provider.js";
import { rasterType } from "./raster.js";
import { referenceDigest } from "./comic-ticket.js";

const EXTENSION = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
const NO_TEXT = "Artwork only. No written text, letters, numbers, labels, speech balloons, captions, signatures, watermarks or page borders.";

function visualStyle(plan) {
  return comicStyle(plan.styleId).prompt ?? plan.visualStyle;
}

function lineupPosition(offset) {
  return `row ${Math.floor(offset / 3) + 1}, column ${(offset % 3) + 1}`;
}

export function referencePrompt(plan) {
  return ["Draw a single character reference lineup for the comic, with one clearly separated full-body three-quarter view of each listed character, on a plain background.",
    "Place them in the listed order from left to right, at most three per row. Keep each face, hairstyle, silhouette, clothes and distinguishing marks exact. Do not label the slots or add people.",
    `Locked page visual style: ${JSON.stringify(visualStyle(plan))}.`,
    `Locked cast (IDs and positions are not written): ${JSON.stringify(plan.characters.map((role, offset) => ({ ...role, referencePosition: lineupPosition(offset) })))}.`, NO_TEXT].join("\n");
}

// A work reference can order characters differently from a page's temporary C1…C6 IDs.
export function panelPrompt(plan, panel, withReference, referenceIndex = (id) => plan.characters.findIndex((role) => role.id === id)) {
  const cast = panel.positions.map(({ id, x, y }) => ({
    ...plan.characters.find((role) => role.id === id),
    ...(withReference && { referencePosition: lineupPosition(referenceIndex(id)) }),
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

export function imageResponse({ bytes, type }, extraHeaders = {}) {
  // Feed the validated buffer directly to the byte stream, avoiding a full BufferSource copy.
  const body = new ReadableStream({ type: "bytes", start(controller) {
    controller.enqueue(bytes);
    controller.close();
  } });
  return new Response(body, { headers: { ...NO_STORE, "Content-Type": type, ...extraHeaders } });
}

export async function renderComicArt(prompt, { image, secrets }, env, url, singleRasterLimit, reference) {
  const parameters = { prompt, n: 1, ...(image.model && { model: image.model }), ...(image.size && { size: image.size }),
    ...(image.responseFormat && { response_format: image.responseFormat }) };
  let body, provider;
  if (reference) {
    body = new FormData();
    for (const [name, value] of Object.entries(parameters)) body.set(name, String(value));
    body.set("image", reference, `cast.${EXTENSION[reference.type]}`);
    provider = { ...image, endpoint: image.editsEndpoint };
  } else {
    body = JSON.stringify(parameters);
    provider = image;
  }
  await limitRequest(env.GENERATION_LIMIT, "image-generation", "生图");
  return requestImages(body, provider, { workerHost: url.hostname, secrets, singleRasterLimit });
}

export async function checkedReferenceDigest(reference, maxBytes, invalid) {
  if (!(reference instanceof File) || !Object.hasOwn(EXTENSION, reference.type)
      || reference.size < 1 || reference.size > maxBytes) throw invalid();
  const bytes = await reference.bytes();
  let type;
  try {
    type = rasterType(bytes);
  } catch {
    // The bytes came from the client, not from the upstream provider.
    throw invalid();
  }
  if (type !== reference.type) throw invalid();
  return referenceDigest(bytes);
}
