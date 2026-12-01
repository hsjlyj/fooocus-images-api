import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Miniflare, Response, convertV4MiniflareOptions } from "miniflare";
import { previewCompletion } from "./fixtures/comic.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const wrangler = JSON.parse(readFileSync(resolve(root, "wrangler.json"), "utf8"));
const main = resolve(root, wrangler.main);
const modulesRoot = dirname(main);
// Workers source files are plain ESM, with no npm dependencies to bundle.
const modules = [basename(main), ...readdirSync(modulesRoot, { withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name.endsWith(".js") && entry.name !== basename(main))
  .map((entry) => entry.name)]
  .map((name) => ({ type: "ESModule", path: resolve(modulesRoot, name) }));

// Added only to long-work fixtures. Never part of the real Worker or the browser bundle.
const longWorkEntry = { type: "ESModule", path: resolve(modulesRoot, "__local_long_work_fixture.mjs"), contents: `
  import worker from './${basename(main)}';
  const realNow = Date.now.bind(Date);
  let advance = 0;
  Date.now = () => realNow() + advance;
  export default { async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === '/api/_local-fixture/clock' && request.method === 'POST') {
      const ms = (await request.json()).ms;
      if (!Number.isSafeInteger(ms) || ms < 0 || ms > 40000000000) return new Response(null, { status: 400 });
      advance = ms;
      return Response.json({ advance });
    }
    if (path === '/api/_local-fixture/long') return env.LOCAL_LONG_SCENARIO.fetch(request);
    return worker.fetch(request, env, ctx);
  } };
` };

export const HOST = "127.0.0.1";
export const PREVIEW_PORT = 8787;
export const GENERATION_TOKEN = "local-preview-generation-token-not-a-secret";
export const ADMIN_TOKEN = "local-preview-admin-token-not-a-secret";
export const PROVIDER_KEY = "local-fixture-provider-key-not-a-secret";
export const MODEL = "fixture-image-model";
const baseURL = "https://images-fixture.example.test/custom/v1/";
export const PROVIDER_URL = `${baseURL}images/generations`;
export const EDITS_URL = `${baseURL}images/edits`;
const textBaseURL = "https://text-fixture.example.test/custom/v1/";
export const TEXT_URL = `${textBaseURL}chat/completions`;
export const TEXT_PROVIDER_KEY = "local-fixture-text-provider-key-not-a-secret";
export const TEXT_MODEL = "fixture-text-model";
const cdnHost = "cdn-fixture.example.test";
export const CDN_URL = `https://${cdnHost}/fixture.jpg?variant=local`;
export const JPEG = readFileSync(new URL("./fixtures/local-test-fixture.jpg", import.meta.url));
export const BASE64 = JPEG.toString("base64");
export const GENERATION_LIMIT = wrangler.ratelimits.find(({ name }) => name === "GENERATION_LIMIT").simple.limit;

export function fixtureImageResponse(format) {
  return Response.json({
    created: 1234567890,
    data: [format === "url" ? { url: CDN_URL } : { b64_json: BASE64 }],
  });
}

export function createFixture({
  port = 0, bindings = {}, model, delayMs = 0, record = true, comic = false,
  provider = ({ body }) => fixtureImageResponse(JSON.parse(body).response_format),
  edits = ({ parts }) => fixtureImageResponse(parts.find(({ field }) => field === "response_format")?.value),
  text = previewCompletion,
  cdn = () => new Response(JPEG, { headers: { "Content-Type": "image/jpeg" } }),
  longControl,
} = {}) {
  const vars = {
    OPENAI_BASE_URL: baseURL,
    OPENAI_API_KEY: PROVIDER_KEY,
    FOOOCUS_GENERATION_TOKEN: GENERATION_TOKEN,
    FOOOCUS_ADMIN_TOKEN: ADMIN_TOKEN,
    FOOOCUS_RESULT_HOSTS: cdnHost,
    ...(model !== undefined && { OPENAI_IMAGE_MODEL: model }),
    ...(comic && {
      TEXT_MODEL_BASE_URL: textBaseURL,
      TEXT_MODEL_API_KEY: TEXT_PROVIDER_KEY,
      TEXT_MODEL_NAME: TEXT_MODEL,
    }),
    ...bindings,
  };
  const secrets = [vars.OPENAI_API_KEY, vars.FOOOCUS_GENERATION_TOKEN, vars.FOOOCUS_ADMIN_TOKEN, vars.TEXT_MODEL_API_KEY]
    .filter((value) => typeof value === "string" && value.length > 0);
  const calls = [];
  const redact = (raw) => secrets.reduce((value, secret) => value.replaceAll(secret, "[redacted]"), raw);
  async function outboundService(request) {
    const { method, url, headers } = request;
    const target = method === "POST" && url === PROVIDER_URL ? "provider"
      : comic && method === "POST" && url === EDITS_URL ? "edits"
      : comic && method === "POST" && url === TEXT_URL ? "text"
      : method === "GET" && url === CDN_URL ? "cdn" : "blocked";
    if (target === "blocked") {
      if (record) calls.push({ target, method });
      return new Response(null, { status: 502 });
    }
    const authorization = headers.get("Authorization");
    const apiKeyMatches = authorization === `Bearer ${target === "text" ? TEXT_PROVIDER_KEY : PROVIDER_KEY}`;
    const raw = target === "provider" || target === "text" ? await request.text() : null;
    let parts;
    if (target === "edits") {
      parts = [];
      for (const [field, part] of await request.formData()) {
        parts.push(typeof part === "string" ? { field, value: redact(part) } : {
          field, name: redact(part.name), type: part.type, bytes: Buffer.from(await part.arrayBuffer()),
        });
      }
    }
    const call = {
      target,
      method,
      url,
      body: raw === null ? null : redact(raw),
      ...(parts && { parts }),
      apiKeyMatches,
      hasAuthorization: authorization !== null,
      hasClientHeaders: ["Cookie", "Origin", "Referer", "X-Fooocus-Request", "X-Fixture-Client", "X-API-Key"]
        .some((name) => headers.has(name)),
      hasCredentialInHeaders: Array.from(headers).some(([, value]) => secrets.some((secret) => value.includes(secret))),
      contentType: headers.get("Content-Type"),
      accept: headers.get("Accept"),
    };
    if (record) calls.push(call);
    if (target === "cdn") return cdn(call);
    if (!apiKeyMatches) return new Response(null, { status: 401 });
    if (delayMs) await delay(delayMs);
    if (target === "text") return text(call);
    if (target === "edits") return edits(call);
    return provider(call);
  }

  // Miniflare v5 beta's explicit v4 adapter supports the Wrangler asset rules,
  // native RateLimit binding, and a complete replacement for Worker global fetch.
  // The local callback never delegates to real networking. Do not preload remote Request.cf.
  const mf = new Miniflare(convertV4MiniflareOptions({
    host: HOST,
    port,
    cf: false,
    logRequests: false,
    telemetry: { enabled: false },
    rootPath: root,
    name: wrangler.name,
    compatibilityDate: wrangler.compatibility_date,
    compatibilityFlags: wrangler.compatibility_flags,
    modulesRoot,
    modules: longControl ? [longWorkEntry, ...modules] : modules,
    bindings: vars,
    ...(longControl && { serviceBindings: { LOCAL_LONG_SCENARIO: longControl } }),
    assets: {
      directory: resolve(root, wrangler.assets.directory),
      routerConfig: { has_user_worker: true },
      run_worker_first: wrangler.assets.run_worker_first,
    },
    ratelimits: Object.fromEntries(wrangler.ratelimits.map(({ name, ...rule }) => [name,
      longControl ? { ...rule, simple: { ...rule.simple, limit: 200 } } : rule])),
    outboundService,
    unsafeRegisterWorker: false,
  }));
  return { mf, calls };
}
