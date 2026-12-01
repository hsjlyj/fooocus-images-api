import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { crc32 } from "node:zlib";
import { FormData, Response } from "miniflare";
import { largePNG } from "./fixtures/large-image.mjs";
import { planComic } from "../src/comic-plan.js";
import { comicStyle } from "../src/comic-styles.js";
import { comicKey } from "../src/comic-ticket.js";
import { loadComicProviders } from "../src/config.js";
import {
  ADMIN_TOKEN, CDN_URL, EDITS_URL, GENERATION_LIMIT, GENERATION_TOKEN, JPEG, MODEL, PROVIDER_KEY, PROVIDER_URL,
  TEXT_MODEL, TEXT_PROVIDER_KEY, TEXT_URL, createFixture, fixtureImageResponse,
} from "./fixture.mjs";
import { AUTO_VISUAL_STYLE, FIVE_PANEL_NOVEL, NOVEL, PREVIOUS, SILENT_NOVEL, URL_PANEL_SCENE,
  chatCompletion, previewPlan } from "./fixtures/comic.mjs";

const ORIGIN = "https://fooocus.example.test";
const OPTIONS = "/api/comic/options";
const PLAN = "/api/comic/plan";
const APPROVE = "/api/comic/approve";
const REFERENCE = "/api/comic/reference";
const APPROVE_REFERENCE = "/api/comic/approve-reference";
const PANEL = "/api/comic/panel";
const MARKER = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "X-Fooocus-Request": "1" };
const CLIENT = { Cookie: `client=${ADMIN_TOKEN}`, Referer: `${ORIGIN}/comic/`, "X-Fixture-Client": GENERATION_TOKEN };
const PRESET_CUES = {
  "manga-tone": /(?=.*black-and-white)(?=.*screentone)/s,
  "clear-line": /(?=.*uniform contours)(?=.*flat colors)/s,
};
const REDIRECT_TO = "https://never-follow.example.test/private-canary";
const MiB = 1024 * 1024;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_ENV = {
  OPENAI_API_KEY: PROVIDER_KEY, OPENAI_BASE_URL: new URL("../", PROVIDER_URL).href, OPENAI_IMAGE_MODEL: MODEL,
  TEXT_MODEL_API_KEY: TEXT_PROVIDER_KEY, TEXT_MODEL_BASE_URL: new URL("../", TEXT_URL).href, TEXT_MODEL_NAME: TEXT_MODEL,
};

function fixture(t, options = {}) {
  const { mf, calls } = createFixture({ comic: true, model: MODEL, ...options });
  t.after(() => mf.dispose());
  return {
    calls,
    request: (path, init) => mf.dispatchFetch(`${ORIGIN}${path}`, { ...init, redirect: "manual" }),
  };
}

function post(body, headers, token = GENERATION_TOKEN) {
  const multipart = body instanceof FormData;
  return {
    method: "POST",
    headers: {
      ...MARKER, ...CLIENT,
      ...(token && { Authorization: `Bearer ${token}` }),
      ...(!multipart && { "Content-Type": "application/json" }),
      ...headers,
    },
    body: multipart || typeof body === "string" ? body : JSON.stringify(body),
  };
}

function noLeak(text, ...extra) {
  for (const value of [NOVEL, PROVIDER_KEY, TEXT_PROVIDER_KEY, GENERATION_TOKEN, ADMIN_TOKEN,
    TEXT_URL, CDN_URL, PROVIDER_URL, EDITS_URL, "data:image/", ...extra]) {
    assert.equal(text.includes(value), false, "response must not expose a secret, URL, or the submitted novel");
  }
}

async function errorResponse(response, status, ...extra) {
  assert.equal(response.headers.has("location"), false);
  assert.match(response.headers.get("x-fooocus-request-id"), REQUEST_ID);
  assert.equal(response.headers.get("cache-control"), "no-store");
  if (status < 100) assert.equal(Math.floor(response.status / 100), status, `unexpected status ${response.status}`);
  else assert.equal(response.status, status);
  const text = await response.text();
  noLeak(text, ...extra);
  const { error } = JSON.parse(text);
  assert.equal(typeof error.code, "string");
  assert.match(error.message, /\S/);
  return error;
}

async function expectComicError(response, status, code, ...extra) {
  assert.equal((await errorResponse(response, status, ...extra)).code, code);
}

async function makeDraft(request, style, novel = NOVEL, previous) {
  const response = await request(PLAN, post({ novel, ...(style && { style }), ...(previous !== undefined && { previous }) }));
  assert.match(response.headers.get("x-fooocus-request-id"), REQUEST_ID);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.equal(response.status, 200, text);
  noLeak(text);
  const result = JSON.parse(text);
  assert.equal(result.plan.version, 2);
  assert.equal(result.plan.styleId, style ?? "auto");
  assert.equal(typeof result.ticket, "string");
  assert.ok(result.ticket.length > 0);
  return result;
}

async function approve(request, ticket, plan) {
  const response = await request(APPROVE, post({ ticket, plan }));
  assert.match(response.headers.get("x-fooocus-request-id"), REQUEST_ID);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const result = JSON.parse(text);
  assert.ok(result.ticket);
  assert.notEqual(result.ticket, ticket);
  return result;
}

async function makePlan(request, style, novel = NOVEL) {
  const draft = await makeDraft(request, style, novel);
  return { ...draft, ...await approve(request, draft.ticket, draft.plan) };
}

async function expectImage(response, expected = JPEG, type = "image/jpeg") {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), type);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.has("location"), false);
  assert.match(response.headers.get("x-fooocus-request-id"), REQUEST_ID);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.length, expected.length);
  assert.ok(bytes.equals(expected), "the image bytes must be unchanged");
  if (type === "image/png") assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [512, 512]);
}

function checkUpstream(call, url) {
  assert.equal(call.method, "POST");
  assert.equal(call.url, url);
  assert.equal(call.apiKeyMatches, true);
  assert.equal(call.hasAuthorization, true);
  assert.equal(call.hasClientHeaders, false);
}

function tamper(value) {
  const middle = Math.floor(value.length / 2);
  return value.slice(0, middle) + (value[middle] === "A" ? "B" : "A") + value.slice(middle + 1);
}

function panelForm(ticket, index, proof, reference = JPEG, type = "image/jpeg") {
  const form = referenceForm(ticket, proof, reference, type);
  form.set("index", String(index));
  return form;
}

function referenceForm(ticket, proof, reference = JPEG, type = "image/jpeg") {
  const form = new FormData();
  form.set("ticket", ticket);
  form.set("proof", proof);
  form.set("reference", new Blob([reference], { type }), type === "image/png" ? "fixture.png" : "fixture.jpg");
  return form;
}

async function approveReference(request, ticket, candidate, bytes, type) {
  const response = await request(APPROVE_REFERENCE, post(referenceForm(ticket, candidate, bytes, type)));
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const { proof } = JSON.parse(text);
  assert.ok(proof);
  assert.notEqual(proof, candidate);
  return proof;
}

test("comic page and public options are free; mutations require authorization and same-origin marker", async (t) => {
  const { request, calls } = fixture(t, { comic: false });
  const page = await request("/comic/");
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type"), /^text\/html\b/);
  assert.match(await page.text(), /漫画/);
  const unavailable = await request(OPTIONS);
  assert.equal(unavailable.status, 200);
  assert.equal(unavailable.headers.get("cache-control"), "no-store");
  const body = await unavailable.text();
  noLeak(body);
  const options = JSON.parse(body);
  assert.equal(options.enabled, false);
  assert.equal(options.mode, null);
  assert.equal(options.styles[0].id, "auto");
  assert.ok(Object.keys(PRESET_CUES).every((id) => options.styles.some((style) => style.id === id)));
  assert.equal(options.limits.minNovel, 20);
  assert.equal(options.limits.maxNovel, 1800);
  assert.equal(options.limits.maxCharacters, 6);
  assert.equal(options.limits.minPanels, 3);
  assert.equal(options.limits.maxPanels, 5);
  const wrongMethod = await request(PLAN);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  await errorResponse(wrongMethod, 405);
  await errorResponse(await request(OPTIONS, post({})), 405);
  assert.deepEqual(calls, []);

  const active = fixture(t);
  for (const [path, payload] of [[PLAN, { novel: NOVEL }], [APPROVE, { ticket: "placeholder", plan: {} }],
    [REFERENCE, { ticket: "placeholder" }], [APPROVE_REFERENCE, referenceForm("placeholder", "placeholder")],
    [PANEL, { ticket: "placeholder", index: 1 }]]) {
    await errorResponse(await active.request(path, post(payload, undefined, null)), 401);
    await errorResponse(await active.request(path, post(payload, undefined, ADMIN_TOKEN)), 401);
    await errorResponse(await active.request(path, post(payload, { "X-Fooocus-Request": "0" })), 403);
    await errorResponse(await active.request(path, post(payload, { Origin: "https://cross-origin.example.test" })), 403);
  }
  for (const payload of ["{", [], { novel: "中".repeat(19) }, { novel: "𠮷".repeat(1801) },
    { novel: NOVEL, style: "not-a-style" }, { novel: NOVEL, model: "injected-model" },
    { novel: NOVEL, base_url: REDIRECT_TO }]) {
    await errorResponse(await active.request(PLAN, post(payload)), 4);
  }
  assert.deepEqual(active.calls, []);
});

test("generations-only workflow pins two different style presets and auto supplies the visual style", async (t) => {
  const { request, calls } = fixture(t, {
    provider: ({ body }) => fixtureImageResponse(JSON.parse(body).prompt.includes(URL_PANEL_SCENE) ? "url" : undefined),
  });
  const options = await (await request(OPTIONS)).json();
  assert.equal(options.enabled, true);
  assert.equal(options.mode, "prompt");

  for (const [style, cue, panels] of [
    ["manga-tone", PRESET_CUES["manga-tone"], 4],
    ["clear-line", PRESET_CUES["clear-line"], 1],
    [undefined, /coastal woodcut/, 1],
  ]) {
    const novel = style ? NOVEL : NOVEL + "𠮷".repeat(1800 - [...NOVEL].length);
    const { ticket, plan, mode } = await makePlan(request, style, novel);
    assert.equal(mode, "prompt");
    const { version, styleId, ...content } = plan;
    const { characters, panels: planPanels } = plan;
    assert.deepEqual(content, previewPlan(style ? "" : AUTO_VISUAL_STYLE));
    const chat = calls.at(-1);
    assert.equal(chat.target, "text");
    checkUpstream(chat, TEXT_URL);
    assert.match(chat.contentType, /^application\/json\b/);
    const { model, messages } = JSON.parse(chat.body);
    assert.equal(model, TEXT_MODEL);
    const system = messages.find(({ role }) => role === "system").content;
    assert.ok(messages.some(({ role, content }) => role === "user" && JSON.parse(content).novel === novel));
    assert.equal(system.includes(novel), false);
    if (style) {
      assert.match(system, cue);
      assert.doesNotMatch(system, PRESET_CUES[style === "manga-tone" ? "clear-line" : "manga-tone"]);
    }

    if (style === "manga-tone") {
      const before = calls.length;
      await errorResponse(await request(REFERENCE, post({ ticket })), 4);
      for (const extra of [{ index: 5 }, { style: "clear-line" }, { visualStyle: "injected style" },
        { api_key: "injected-key" }, { base_url: REDIRECT_TO }, { model: "injected-model" }]) {
        await errorResponse(await request(PANEL, post({ ticket, index: 1, ...extra })), 4);
      }
      assert.equal(calls.length, before);
    }

    for (const panel of planPanels.slice(0, panels)) {
      const start = calls.length;
      await expectImage(await request(PANEL, post({ ticket, index: panel.id })));
      const fetchedURL = panel.scene === URL_PANEL_SCENE;
      assert.deepEqual(calls.slice(start).map(({ target }) => target), fetchedURL ? ["provider", "cdn"] : ["provider"]);
      const image = calls[start];
      checkUpstream(image, PROVIDER_URL);
      const body = JSON.parse(image.body);
      assert.equal(body.model, MODEL);
      assert.equal(body.n, 1);
      assert.match(body.prompt, cue);
      assert.ok(body.prompt.includes(panel.scene));
      assert.equal(body.prompt.includes(NOVEL), false);
      if (style) assert.doesNotMatch(body.prompt, PRESET_CUES[style === "manga-tone" ? "clear-line" : "manga-tone"]);
      for (const role of characters) {
        assert.equal(body.prompt.includes(role.appearance), panel.characters.includes(role.id));
      }
      if (fetchedURL) {
        const cdn = calls[start + 1];
        assert.equal(cdn.method, "GET");
        assert.equal(cdn.url, CDN_URL);
        assert.equal(cdn.hasAuthorization, false);
        assert.equal(cdn.hasClientHeaders, false);
        assert.equal(cdn.hasCredentialInHeaders, false);
      }
    }
  }
});

test("reference workflow signs exact bytes, edits only cast panels, and retries the same panel", async (t) => {
  let failEdit = true;
  const { request, calls } = fixture(t, {
    bindings: { FOOOCUS_COMIC_REFERENCE_MODE: "edits" },
    edits: () => {
      if (failEdit) {
        failEdit = false;
        return new Response(null, { status: 307, headers: { Location: REDIRECT_TO } });
      }
      return fixtureImageResponse();
    },
  });
  const options = await (await request(OPTIONS)).json();
  assert.equal(options.mode, "reference");
  const { ticket, plan, mode } = await makePlan(request, "manga-tone");
  assert.equal(mode, "reference");
  const { ticket: otherTicket } = await makePlan(request, "clear-line");
  const reference = await request(REFERENCE, post({ ticket }));
  const candidate = reference.headers.get("x-comic-reference-candidate");
  assert.ok(candidate);
  noLeak(candidate);
  await expectImage(reference);
  const sheet = calls.at(-1);
  checkUpstream(sheet, PROVIDER_URL);
  const sheetPrompt = JSON.parse(sheet.body).prompt;
  assert.match(sheetPrompt, PRESET_CUES["manga-tone"]);
  for (const { id, appearance } of plan.characters) {
    assert.ok(sheetPrompt.includes(id));
    assert.ok(sheetPrompt.includes(appearance));
  }
  assert.equal(sheetPrompt.includes(NOVEL), false);

  // Change the reference's exact bytes without invalidating the JPEG raster (insert a COM marker).
  const modifiedJPEG = Buffer.concat([JPEG.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, 7]), Buffer.from("extra"), JPEG.subarray(2)]);
  const afterCandidate = calls.length;
  await expectComicError(await request(PANEL, post(panelForm(ticket, 2, candidate))), 400, "invalid_comic_reference");
  await expectComicError(await request(APPROVE_REFERENCE, post(referenceForm(ticket, candidate, modifiedJPEG))), 400, "invalid_comic_reference");
  await expectComicError(await request(APPROVE_REFERENCE, post(referenceForm(otherTicket, candidate))), 400, "invalid_comic_reference");
  const proof = await approveReference(request, ticket, candidate);
  assert.equal(calls.length, afterCandidate, "neither confirming nor rejecting proof can contact an upstream");
  const invalid = [
    { ticket, index: 2 },
    { ticket: tamper(ticket), index: 4 },
    panelForm(ticket, 2, tamper(proof)),
    panelForm(ticket, 2, ""),
    panelForm(otherTicket, 2, proof),
    panelForm(ticket, 2, proof, modifiedJPEG),
    panelForm(ticket, 2, proof, Buffer.from("not a JPEG")),
    panelForm(ticket, 2, proof, JPEG, "image/svg+xml"),
  ];
  const injected = panelForm(ticket, 2, proof);
  injected.set("model", "untrusted-model");
  invalid.push(injected);
  const before = calls.length;
  for (const payload of invalid) await errorResponse(await request(PANEL, post(payload)), 4);
  await errorResponse(await request(REFERENCE, post({ ticket, base_url: REDIRECT_TO })), 4);
  assert.equal(calls.length, before);

  await expectComicError(await request(PANEL, post(panelForm(ticket, 2, proof))), 502, "upstream_unavailable", REDIRECT_TO);
  for (const index of [2, 1, 3]) await expectImage(await request(PANEL, post(panelForm(ticket, index, proof))));
  await expectImage(await request(PANEL, post({ ticket, index: 4 })));
  const rendered = calls.slice(before);
  assert.deepEqual(rendered.map(({ target }) => target), ["edits", "edits", "edits", "edits", "provider"]);
  const prompts = rendered.slice(0, 4).map((call, position) => {
    checkUpstream(call, EDITS_URL);
    assert.match(call.contentType, /^multipart\/form-data;\s*boundary=/);
    const files = call.parts.filter(({ bytes }) => bytes);
    assert.equal(files.length, 1);
    assert.equal(files[0].field, "image");
    assert.equal(files[0].type, "image/jpeg");
    assert.deepEqual(files[0].bytes, JPEG);
    const fields = Object.fromEntries(call.parts.filter(({ bytes }) => !bytes).map(({ field, value }) => [field, value]));
    assert.equal(fields.n, "1");
    assert.equal(fields.model, MODEL);
    assert.match(fields.prompt, PRESET_CUES["manga-tone"]);
    const panel = plan.panels[[2, 2, 1, 3][position] - 1];
    assert.ok(fields.prompt.includes(panel.scene));
    assert.equal(fields.prompt.includes(NOVEL), false);
    for (const { id, appearance } of plan.characters) {
      assert.equal(fields.prompt.includes(appearance), panel.characters.includes(id));
      if (panel.characters.includes(id)) assert.ok(fields.prompt.includes(id));
      if (panel.characters.includes(id)) assert.ok(fields.prompt.includes(plan.characters.find((role) => role.id === id).lookVersion));
    }
    return fields.prompt;
  });
  assert.equal(prompts[0], prompts[1]);
  const characterless = JSON.parse(rendered.at(-1).body).prompt;
  assert.ok(characterless.includes(URL_PANEL_SCENE));
  assert.ok(plan.characters.every(({ appearance }) => !characterless.includes(appearance)));
});

test("planner rejects invalid JSON, unknown role IDs and credential echoes, then reaches its own quota", async (t) => {
  const bad = previewPlan();
  bad.panels[0].characters = ["C6"];
  const canary = "private raw model metadata";
  const answers = [
    () => chatCompletion(`not JSON: ${NOVEL}`),
    () => chatCompletion(JSON.stringify(bad)),
    () => Response.json({
      choices: [{ message: { role: "assistant", content: JSON.stringify(previewPlan()) } }],
      metadata: { note: canary, echo: TEXT_PROVIDER_KEY },
    }),
  ];
  const { request, calls } = fixture(t, { text: () => answers.shift()() });
  for (let i = 0; i < 3; i++) {
    await expectComicError(await request(PLAN, post({ novel: NOVEL })), 502, "invalid_comic_plan", canary);
    assert.equal(calls.length, i + 1);
  }
  await expectComicError(await request(PLAN, post({ novel: NOVEL })), 429, "rate_limited");
  assert.deepEqual(calls.map(({ target }) => target), ["text", "text", "text"]);

  const echoedNovel = previewPlan();
  echoedNovel.panels[0].scene = NOVEL;
  const unsafe = [
    () => chatCompletion(JSON.stringify(echoedNovel)),
    () => chatCompletion("z".repeat(64 * 1024)),
  ];
  const echo = fixture(t, { text: () => unsafe.shift()() });
  await expectComicError(await echo.request(PLAN, post({ novel: NOVEL })), 502, "invalid_comic_plan");
  await expectComicError(await echo.request(PLAN, post({ novel: NOVEL })), 502, "text_response_too_large");
  assert.deepEqual(echo.calls.map(({ target }) => target), ["text", "text"]);
});

test("text deadlines and redirects fail locally, and the planner cannot rewrite a fixed preset", async (t) => {
  const { request, calls } = fixture(t, {
    bindings: { FOOOCUS_TEXT_TIMEOUT: "0.6" },
    text: async () => {
      if (calls.length === 1) return new Response(null, { status: 307, headers: { Location: REDIRECT_TO } });
      if (calls.length === 3) await delay(1200);
      return chatCompletion(JSON.stringify(previewPlan()));
    },
  });
  await expectComicError(await request(PLAN, post({ novel: NOVEL })), 502, "text_upstream_unavailable", REDIRECT_TO);
  // An otherwise valid reply tried to supply its own visual style for a selected preset.
  await expectComicError(await request(PLAN, post({ novel: NOVEL, style: "manga-tone" })), 502, "invalid_comic_plan", AUTO_VISUAL_STYLE);
  await expectComicError(await request(PLAN, post({ novel: NOVEL })), 504, "text_upstream_timeout");
  assert.deepEqual(calls.map(({ target }) => target), ["text", "text", "text"]);
});

test("the planning default allows a 46.5 s response but still expires at 90 s", async (t) => {
  for (const [name, override, responseAt, deadline] of [
    ["45 s override times out a 46.5 s plan", "45", 46_500, 45_000],
    ["default admits that same four-panel plan", undefined, 46_500, 90_000],
    ["default rejects plans beyond 90 s", undefined, 90_001, 90_000],
  ]) {
    await t.test(name, async (sub) => {
      sub.mock.timers.enable({ apis: ["setTimeout"] });
      const abort = new AbortController();
      let deadlineTimer;
      // Node's native AbortSignal.timeout uses internal timers; put it on the same virtual clock as fetch.
      sub.mock.method(AbortSignal, "timeout", (ms) => {
        deadlineTimer = setTimeout(() => abort.abort(), ms);
        return abort.signal;
      });
      let didRespond = false;
      const reply = sub.mock.method(globalThis, "fetch", (url, { signal }) => {
        assert.equal(url, TEXT_URL);
        assert.equal(signal, abort.signal);
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            didRespond = true;
            resolve(chatCompletion(JSON.stringify(previewPlan())));
          }, responseAt);
          function onAbort() {
            clearTimeout(timer);
            reject(signal.reason);
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      });
      try {
        const { text, secrets } = loadComicProviders({
          ...PROVIDER_ENV, ...(override !== undefined && { FOOOCUS_TEXT_TIMEOUT: override }),
        }, new URL(ORIGIN));
        const outcome = planComic(NOVEL, comicStyle("auto"), text, secrets)
          .then((plan) => ({ plan }), (error) => ({ error }));
        const timesOut = deadline < responseAt;
        const expectedFinish = Math.min(responseAt, deadline);
        sub.mock.timers.tick(expectedFinish - 1);
        assert.equal(abort.signal.aborted, false);
        assert.equal(didRespond, false);
        sub.mock.timers.tick(1);
        assert.equal(abort.signal.aborted, timesOut);
        assert.equal(didRespond, !timesOut);
        const { plan, error } = await outcome;
        if (timesOut) {
          assert.equal(error?.status, 504);
          assert.equal(error?.code, "text_upstream_timeout");
          sub.mock.timers.tick(responseAt - deadline);
          assert.equal(didRespond, false, "the abort cancelled the pending provider response");
        } else {
          assert.ifError(error);
          assert.deepEqual(plan.panels.map(({ id }) => id), [1, 2, 3, 4]);
        }
        assert.equal(reply.mock.callCount(), 1);
      } finally {
        clearTimeout(deadlineTimer);
        abort.abort(); // Releases the mock fetch listener if an assertion failed early.
        sub.mock.restoreAll();
        sub.mock.timers.reset();
      }
    });
  }
});

test("comic CDN redirects, untrusted hosts, and download deadlines fail without retrying generation", async (t) => {
  let imageURL = CDN_URL;
  let downloads = 0;
  const canary = "private comic CDN response";
  const { request, calls } = fixture(t, {
    bindings: { FOOOCUS_IMAGE_TIMEOUT: "0.8" },
    provider: () => Response.json({ data: [{ url: imageURL }] }),
    cdn: async () => {
      if (++downloads === 1) return new Response(null, { status: 302, headers: { Location: REDIRECT_TO } });
      await delay(1600);
      return new Response(canary, { status: 404 });
    },
  });
  const { ticket } = await makePlan(request);
  for (const [url, status, code, targets] of [
    [CDN_URL, 502, "image_download_failed", ["provider", "cdn"]],
    [REDIRECT_TO, 502, "untrusted_image_url", ["provider"]],
    [CDN_URL, 504, "image_download_timeout", ["provider", "cdn"]],
  ]) {
    imageURL = url;
    const start = calls.length;
    await expectComicError(await request(PANEL, post({ ticket, index: 1 })), status, code, REDIRECT_TO, canary);
    assert.deepEqual(calls.slice(start).map(({ target }) => target), targets);
  }
});

test("comic panels return large CDN and Base64 rasters within the decoded 16 MiB limit", async (t) => {
  let format, png;
  const canary = "raw comic provider metadata";
  const { request, calls } = fixture(t, {
    provider: () => format === "url" ? fixtureImageResponse("url")
      : Response.json({ data: [{ b64_json: png.toString("base64") }], metadata: canary }),
    cdn: () => new Response(png, { headers: { "Content-Type": "image/png" } }),
  });
  const { ticket, plan } = await makePlan(request);
  assert.equal(plan.panels.length, 4);
  assert.deepEqual(calls.map(({ target }) => target), ["text"]);
  for (const [kind, byteLength] of [
    ["url", 16 * MiB], ["b64", 16 * MiB], ["url", 16 * MiB + 1], ["b64", 16 * MiB + 1],
  ]) {
    format = kind;
    png = largePNG(byteLength);
    const start = calls.length;
    const response = await request(PANEL, post({ ticket, index: 1 }));
    if (byteLength > 16 * MiB) {
      await expectComicError(response, 502, "upstream_image_too_large", canary, "iVBORw0KGgo");
    } else {
      await expectImage(response, png, "image/png");
    }
    const attempt = calls.slice(start);
    assert.deepEqual(attempt.map(({ target }) => target), kind === "url" ? ["provider", "cdn"] : ["provider"]);
    checkUpstream(attempt[0], PROVIDER_URL);
    const { model, n } = JSON.parse(attempt[0].body);
    assert.deepEqual({ model, n }, { model: MODEL, n: 1 });
    if (kind === "url") {
      const cdn = attempt[1];
      assert.equal(cdn.url, CDN_URL);
      assert.equal(cdn.hasAuthorization, false);
      assert.equal(cdn.hasClientHeaders, false);
      assert.equal(cdn.hasCredentialInHeaders, false);
    }
    png = undefined;
  }
});

test("larger panels still enforce raster MIME types, side lengths, and pixel counts", async (t) => {
  const png = largePNG(MiB);
  function declaredSize(width, height) {
    const bytes = Buffer.from(png);
    // The Worker must reject oversized IHDR claims before a browser attempts decoding.
    bytes.writeUInt32BE(width, 16);
    bytes.writeUInt32BE(height, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    return bytes;
  }
  let cdnReply;
  const { request, calls } = fixture(t, {
    provider: () => fixtureImageResponse("url"),
    cdn: () => cdnReply,
  });
  const { ticket } = await makePlan(request);
  for (const [type, bytes, code] of [
    [undefined, png, null],
    ["; charset=utf-8", png, "invalid_upstream_image"],
    ["image/jpeg", png, "invalid_upstream_image"],
    ["image/png", declaredSize(8193, 1), "upstream_image_too_large"],
    ["image/png", declaredSize(4097, 4096), "upstream_image_too_large"],
  ]) {
    cdnReply = new Response(bytes, { headers: type === undefined ? {} : { "Content-Type": type } });
    const start = calls.length;
    const response = await request(PANEL, post({ ticket, index: 1 }));
    if (code) await expectComicError(response, 502, code);
    else await expectImage(response, png, "image/png");
    assert.deepEqual(calls.slice(start).map(({ target }) => target), ["provider", "cdn"]);
  }
});

test("reference output and proof-bound multipart uploads each retain the 8 MiB limit", async (t) => {
  const bindings = { FOOOCUS_COMIC_REFERENCE_MODE: "edits" };
  let format, png;
  let generatePanel = false;
  const { request, calls } = fixture(t, {
    bindings,
    provider: () => generatePanel ? fixtureImageResponse()
      : format === "url" ? fixtureImageResponse("url") : Response.json({ data: [{ b64_json: png.toString("base64") }] }),
    cdn: () => new Response(png, { headers: { "Content-Type": "image/png" } }),
    edits: () => Response.json({ data: [{ b64_json: largePNG().toString("base64") }] }),
  });
  const { ticket } = await makePlan(request);
  const key = await comicKey(loadComicProviders({ ...PROVIDER_ENV, ...bindings }, new URL(ORIGIN)), ORIGIN);
  async function proofFor(bytes, purpose = "reference-approved") {
    const digest = createHash("sha256").update(bytes).digest("base64url");
    const payload = Buffer.from(JSON.stringify([purpose, ticket, digest]));
    return Buffer.from(await crypto.subtle.sign("HMAC", key, payload)).toString("base64url");
  }

  let proof;
  for (const [kind, byteLength] of [["url", 8 * MiB + 1], ["b64", 8 * MiB + 1], ["url", 8 * MiB], ["b64", 8 * MiB]]) {
    format = kind;
    png = largePNG(byteLength);
    const start = calls.length;
    const response = await request(REFERENCE, post({ ticket }));
    if (byteLength > 8 * MiB) {
      assert.equal(response.headers.has("x-comic-reference-candidate"), false);
      await expectComicError(response, 502, "upstream_image_too_large", "iVBORw0KGgo");
    } else {
      proof = response.headers.get("x-comic-reference-candidate");
      assert.equal(proof, await proofFor(png, "reference-candidate"));
      await expectImage(response, png, "image/png");
    }
    assert.deepEqual(calls.slice(start).map(({ target }) => target), kind === "url" ? ["provider", "cdn"] : ["provider"]);
  }

  proof = await approveReference(request, ticket, proof, png, "image/png");
  const start = calls.length;
  {
    const oversized = largePNG(8 * MiB + 1);
    const oversizedProof = await proofFor(oversized);
    await expectComicError(await request(PANEL, post(panelForm(ticket, 1, oversizedProof, oversized, "image/png"))),
      400, "invalid_comic_reference", oversizedProof);
  }
  assert.equal(calls.length, start, "reject the upload before contacting the paid provider");
  await expectImage(await request(PANEL, post(panelForm(ticket, 1, proof, png, "image/png"))), largePNG(), "image/png");
  assert.equal(calls.length, start + 1);
  const edit = calls[start];
  assert.equal(edit.target, "edits");
  checkUpstream(edit, EDITS_URL);
  const files = edit.parts.filter(({ bytes }) => bytes);
  assert.equal(files.length, 1);
  assert.equal(files[0].field, "image");
  assert.equal(files[0].type, "image/png");
  assert.ok(files[0].bytes.equals(png));
  png = undefined;

  // The oversized upload spent no quota, whereas both oversized generated references did.
  generatePanel = true;
  for (let used = 5; used < GENERATION_LIMIT; used++) await expectImage(await request(PANEL, post({ ticket, index: 4 })));
  await expectComicError(await request(PANEL, post({ ticket, index: 4 })), 429, "rate_limited");
  assert.equal(calls.filter(({ target }) => target === "provider" || target === "edits").length, GENERATION_LIMIT);
  assert.equal(calls.filter(({ target }) => target === "text").length, 1);
});

test("a draft cannot spend an image request; re-signing user edits pins what reaches the provider", async (t) => {
  const { request, calls } = fixture(t, { bindings: { FOOOCUS_COMIC_REFERENCE_MODE: "edits" } });
  const draft = await makeDraft(request, "manga-tone", NOVEL, PREVIOUS);
  const { messages } = JSON.parse(calls[0].body);
  assert.deepEqual(JSON.parse(messages[1].content), { novel: NOVEL, previous: PREVIOUS });
  assert.equal(messages[0].content.includes(PREVIOUS), false);
  assert.equal(draft.plan.context.prior, previewPlan("", { previous: PREVIOUS }).context.prior);
  assert.match(draft.plan.context.goal, /灯塔/);
  assert.match(draft.plan.context.cause, /地图/);
  assert.match(draft.plan.context.landing, /石桥/);
  assert.deepEqual(draft.plan.panels[1].text.map(({ speaker, text }) => [speaker, text]), [
    ["C2", "潮退石出，把灯举高。"], ["C1", "那是祖母画的灯塔！"],
  ]);
  for (const [path, payload] of [[REFERENCE, { ticket: draft.ticket }], [PANEL, { ticket: draft.ticket, index: 1 }],
    [APPROVE_REFERENCE, referenceForm(draft.ticket, "placeholder")]]) {
    await expectComicError(await request(path, post(payload)), 409, "comic_approval_required");
  }
  const edited = structuredClone(draft.plan);
  edited.panels[1].scene = "Hand-off; C2 on the left, C1 on the right, hands clear from their faces.";
  edited.characters[0].lookVersion = "雨衣第二版";
  edited.characters[0].appearance = "black bob, red raincoat, red paper lantern";
  for (const modify of [
    (p) => { p.visualStyle = "replace a fixed preset"; },
    (p) => { p.panels[0].positions[0].x = 105; },
    (p) => { p.panels[1].text[0].speaker = "C6"; },
    (p) => { p.panels[2].id = 2; },
    (p) => { p.panels[1].scene = PROVIDER_KEY; },
    (p) => { p.image = "external.png"; },
  ]) {
    const invalid = structuredClone(edited);
    modify(invalid);
    await errorResponse(await request(APPROVE, post({ ticket: draft.ticket, plan: invalid })), 4);
  }
  await errorResponse(await request(APPROVE, post({ ticket: tamper(draft.ticket), plan: edited })), 4);
  const { ticket, plan } = await approve(request, draft.ticket, edited);
  assert.deepEqual(plan, edited);
  assert.deepEqual(calls.map(({ target }) => target), ["text"]);
  const original = await approve(request, draft.ticket, draft.plan);
  const candidate = await request(REFERENCE, post({ ticket: original.ticket }));
  const originalProof = await approveReference(request, original.ticket, candidate.headers.get("x-comic-reference-candidate"));
  await expectImage(candidate);
  await expectComicError(await request(PANEL, post(panelForm(ticket, 2, originalProof))), 400, "invalid_comic_reference");
  const revised = await request(REFERENCE, post({ ticket }));
  const proof = await approveReference(request, ticket, revised.headers.get("x-comic-reference-candidate"));
  await expectImage(revised);
  await expectImage(await request(PANEL, post(panelForm(ticket, 2, proof))));
  assert.deepEqual(calls.map(({ target }) => target), ["text", "provider", "provider", "edits"]);
  const { value: prompt } = calls.at(-1).parts.find(({ field }) => field === "prompt");
  assert.ok(prompt.includes(edited.panels[1].scene));
  assert.ok(prompt.includes(edited.characters[0].lookVersion));
  assert.ok(prompt.includes(edited.characters[0].appearance));
  assert.ok(!prompt.includes(edited.panels[1].text[0].text));
  assert.match(prompt, /(?:reference|lineup)/i);
  assert.match(prompt, /left|right|\b74\b/i);
});

test("no previous passage stays empty; a wordless story uses captions and one deliberate silent beat", async (t) => {
  const { request, calls } = fixture(t);
  const { plan } = await makeDraft(request, undefined, SILENT_NOVEL);
  assert.equal(plan.context.prior, "");
  assert.match(plan.context.cause, /困住渡船/);
  assert.deepEqual(plan.panels.map(({ id, beat }) => [id, beat]), [[1, "opening"], [2, "turn"], [3, "landing"]]);
  assert.deepEqual(plan.panels[1].text, []);
  assert.match(plan.panels[1].silence, /贝壳/);
  assert.ok(plan.panels.flatMap(({ text }) => text).every(({ kind, speaker }) => kind === "caption" && speaker === null));
  const fifth = await makeDraft(request, undefined, FIVE_PANEL_NOVEL);
  assert.deepEqual(fifth.plan.panels.map(({ id, layout, beat }) => [id, layout, beat]), [
    [1, "wide", "opening"], [2, "regular", "progress"], [3, "regular", "progress"], [4, "wide", "turn"], [5, "wide", "landing"],
  ]);
  assert.deepEqual(calls.map(({ target }) => target), ["text", "text"]);
});

test("planner rejects fabricated prior context, bad speakers, bad reading order and accidental silence", async (t) => {
  const invalid = [
    (p) => { p.context.prior = "没有提供的前情。"; },
    (p) => { p.panels[1].text[0].text = "跑回家，不要来找我。"; },
    (p) => { p.panels[2].text[0] = { kind: "dialogue", speaker: "C2", text: "潮退石出，把灯举高。" }; },
    (p) => { [p.panels[0], p.panels[1]] = [p.panels[1], p.panels[0]]; },
    (p) => { for (const panel of p.panels) { panel.silence = "在无声中停顿。"; panel.text = []; } },
    (p) => { p.panels[2].text = []; p.panels[2].silence = ""; },
  ];
  for (const mutate of invalid) {
    const answer = previewPlan();
    mutate(answer);
    const { request, calls } = fixture(t, { text: () => chatCompletion(JSON.stringify(answer)) });
    await expectComicError(await request(PLAN, post({ novel: NOVEL })), 502, "invalid_comic_plan");
    assert.deepEqual(calls.map(({ target }) => target), ["text"]);
  }
});

test("an unsupported edits gateway does not retry, send generations, or disclose the upstream body", async (t) => {
  const canary = "private capability detail from gateway";
  const { request, calls } = fixture(t, {
    bindings: { FOOOCUS_COMIC_REFERENCE_MODE: "edits" },
    edits: () => new Response(canary, { status: 501 }),
  });
  const { ticket } = await makePlan(request);
  const reference = await request(REFERENCE, post({ ticket }));
  const proof = await approveReference(request, ticket, reference.headers.get("x-comic-reference-candidate"));
  await expectImage(reference);
  await errorResponse(await request(PANEL, post(panelForm(ticket, 1, proof))), 502, canary);
  assert.deepEqual(calls.map(({ target }) => target), ["text", "provider", "edits"]);
});
