import { createHash } from "node:crypto";
import { Response } from "miniflare";
import { CDN_URL, createFixture, fixtureImageResponse, HOST, JPEG, MODEL, PREVIEW_PORT } from "./fixture.mjs";
import { URL_PANEL_SCENE, previewCompletion } from "./fixtures/comic.mjs";
import { largePNG } from "./fixtures/large-image.mjs";
import { longScenario } from "./fixtures/long-work.mjs";

const args = process.argv.slice(2);
const has = (flag) => args.includes(`--${flag}`);
const number = (name, fallback, max) => {
  const arg = args.find((value) => value.startsWith(`--${name}=`));
  if (!arg) return fallback;
  const result = Number(arg.slice(name.length + 3));
  if (!Number.isInteger(result) || result < 1 || result > max) throw new Error(`Invalid fixture option --${name}`);
  return result;
};
const port = number("port", PREVIEW_PORT, 65535);
const rejectEditAt = number("reject-edit-at", 0, 1000);
const audit = has("audit-flow");
const hash = (value) => createHash("sha256").update(value).digest("hex");
function trace(target, details = {}) {
  // Fixture diagnostics never print prompts, upstream bodies, headers, URLs, or image bytes.
  if (audit) console.log(`FIXTURE ${JSON.stringify({ target, ...details })}`);
}
let editsCount = 0;
const png = has("large-results") ? largePNG() : null;
const base64 = png?.toString("base64");
function previewImage(format) {
  if (!png) return fixtureImageResponse(format);
  return Response.json({ data: [format === "url" ? { url: CDN_URL } : { b64_json: base64 }] });
}
const long = has("long-work") ? longScenario(JPEG) : null;

const { mf } = createFixture({
  port, model: MODEL, delayMs: 350, record: false, comic: true,
  bindings: { FOOOCUS_COMIC_REFERENCE_MODE: has("prompt-only") ? "off" : "edits" },
  text: (call) => {
    trace("text");
    return previewCompletion(call);
  },
  provider: ({ body }) => {
    const fields = JSON.parse(body);
    const { prompt, response_format, size } = fields;
    const isReference = prompt?.startsWith("Draw a single character reference lineup");
    trace("provider", { fields: Object.keys(fields).sort(), size: size ?? null, promptSha256: hash(prompt ?? ""), isReference });
    if (png && isReference) return fixtureImageResponse("b64_json");
    return previewImage(prompt?.includes(URL_PANEL_SCENE) ? "url" : response_format);
  },
  edits: ({ parts }) => {
    const image = parts.find(({ field }) => field === "image");
    const fields = parts.filter(({ bytes }) => !bytes);
    const rejected = ++editsCount === rejectEditAt;
    trace("edits", {
      fields: fields.map(({ field }) => field).sort(), files: parts.filter(({ bytes }) => bytes).map(({ field }) => field),
      imageSha256: image?.bytes ? hash(image.bytes) : null,
      promptSha256: hash(fields.find(({ field }) => field === "prompt")?.value ?? ""), rejected,
    });
    if (rejected) return new Response(null, { status: 501 });
    return previewImage(fields.find(({ field }) => field === "response_format")?.value ?? "b64_json");
  },
  cdn: () => {
    trace("cdn");
    return png ? new Response(png, { headers: { "Content-Type": "image/png" } }) : new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } });
  },
  ...(long && { longControl: long.control, text: long.text, provider: long.provider, edits: long.edits, cdn: long.cdn }),
});
let stopping;
function stop() {
  stopping ??= mf.dispose();
  return stopping;
}
function onSignal() {
  void stop().catch(() => {
    process.exitCode = 1;
    console.error("Could not dispose local fixture preview.");
  });
}
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);

try {
  await mf.ready;
  if (!stopping) {
    console.log(`LOCAL TEST FIXTURE - NOT AI GENERATED ready at http://${HOST}:${port}/`);
    console.log("Offline fixture: all Worker egress is mocked or blocked.");
    console.log(`Comic preview: http://${HOST}:${port}/comic/`);
    if (long) console.log(`Long comic preview: http://${HOST}:${port}/comic/works/ (QA clock and higher limits, no real providers)`);
    if (png) console.log("Large result fixture: 9 MiB PNG for the workbench and each finished panel; small JPEG reference.");
  }
} catch {
  if (!stopping) {
    process.exitCode = 1;
    console.error("Could not start local fixture preview.");
    await stop();
  }
}
