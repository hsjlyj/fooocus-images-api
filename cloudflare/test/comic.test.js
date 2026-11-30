import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { FormData, Response } from "miniflare";
import {
  ADMIN_TOKEN, CDN_URL, EDITS_URL, GENERATION_TOKEN, JPEG, MODEL, PROVIDER_KEY, PROVIDER_URL,
  TEXT_MODEL, TEXT_PROVIDER_KEY, TEXT_URL, createFixture, fixtureImageResponse,
} from "./fixture.mjs";
import { AUTO_VISUAL_STYLE, NOVEL, URL_PANEL_SCENE, chatCompletion, previewPlan } from "./fixtures/comic.mjs";

const ORIGIN = "https://fooocus.example.test";
const OPTIONS = "/api/comic/options";
const PLAN = "/api/comic/plan";
const REFERENCE = "/api/comic/reference";
const PANEL = "/api/comic/panel";
const MARKER = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "X-Fooocus-Request": "1" };
const CLIENT = { Cookie: `client=${ADMIN_TOKEN}`, Referer: `${ORIGIN}/comic/`, "X-Fixture-Client": GENERATION_TOKEN };
const PRESET_CUES = {
  "manga-tone": /(?=.*black-and-white)(?=.*screentone)/s,
  "clear-line": /(?=.*uniform contours)(?=.*flat colors)/s,
};
const REDIRECT_TO = "https://never-follow.example.test/private-canary";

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
  for (const value of [NOVEL, PROVIDER_KEY, TEXT_PROVIDER_KEY, GENERATION_TOKEN, ADMIN_TOKEN, TEXT_URL, CDN_URL, ...extra]) {
    assert.equal(text.includes(value), false, "response must not expose a secret, URL, or the submitted novel");
  }
}

async function errorResponse(response, status, ...extra) {
  assert.equal(response.headers.has("location"), false);
  assert.equal(response.headers.get("cache-control"), "no-store");
  if (status < 100) assert.equal(Math.floor(response.status / 100), status, `unexpected status ${response.status}`);
  else assert.equal(response.status, status);
  const text = await response.text();
  noLeak(text, ...extra);
  const { error } = JSON.parse(text);
  assert.equal(typeof error.code, "string");
  assert.match(error.message, /\S/);
}

async function makePlan(request, style, novel = NOVEL) {
  const response = await request(PLAN, post({ novel, ...(style && { style }) }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const text = await response.text();
  noLeak(text);
  const result = JSON.parse(text);
  assert.equal(result.plan.version, 1);
  assert.equal(result.plan.styleId, style ?? "auto");
  assert.equal(typeof result.ticket, "string");
  assert.ok(result.ticket.length > 0);
  return result;
}

async function expectImage(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.has("location"), false);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), JPEG);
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
  const form = new FormData();
  form.set("ticket", ticket);
  form.set("index", String(index));
  form.set("proof", proof);
  form.set("reference", new Blob([reference], { type }), "fixture-reference.jpg");
  return form;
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
  assert.deepEqual(options.limits, { minNovel: 20, maxNovel: 1800, maxCharacters: 6, minPanels: 3, maxPanels: 5 });
  const wrongMethod = await request(PLAN);
  assert.equal(wrongMethod.headers.get("allow"), "POST");
  await errorResponse(wrongMethod, 405);
  await errorResponse(await request(OPTIONS, post({})), 405);
  assert.deepEqual(calls, []);

  const active = fixture(t);
  for (const [path, payload] of [[PLAN, { novel: NOVEL }], [REFERENCE, { ticket: "placeholder" }], [PANEL, { ticket: "placeholder", index: 1 }]]) {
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
    const { title, visualStyle, characters, panels: planPanels } = plan;
    assert.deepEqual({ title, visualStyle, characters, panels: planPanels }, previewPlan(style ? "" : AUTO_VISUAL_STYLE));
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
  const proof = reference.headers.get("x-comic-reference-proof");
  assert.ok(proof);
  noLeak(proof);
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

  await errorResponse(await request(PANEL, post(panelForm(ticket, 2, proof))), 5, REDIRECT_TO);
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
  for (let i = 0; i < 3; i++) await errorResponse(await request(PLAN, post({ novel: NOVEL })), 5, canary);
  await errorResponse(await request(PLAN, post({ novel: NOVEL })), 429);
  assert.deepEqual(calls.map(({ target }) => target), ["text", "text", "text"]);

  const echoedNovel = previewPlan();
  echoedNovel.panels[0].scene = NOVEL;
  const unsafe = [
    () => chatCompletion(JSON.stringify(echoedNovel)),
    () => chatCompletion("z".repeat(64 * 1024)),
  ];
  const echo = fixture(t, { text: () => unsafe.shift()() });
  await errorResponse(await echo.request(PLAN, post({ novel: NOVEL })), 502);
  await errorResponse(await echo.request(PLAN, post({ novel: NOVEL })), 502);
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
  await errorResponse(await request(PLAN, post({ novel: NOVEL })), 5, REDIRECT_TO);
  // An otherwise valid reply tried to supply its own visual style for a selected preset.
  await errorResponse(await request(PLAN, post({ novel: NOVEL, style: "manga-tone" })), 5, AUTO_VISUAL_STYLE);
  await errorResponse(await request(PLAN, post({ novel: NOVEL })), 504);
  assert.deepEqual(calls.map(({ target }) => target), ["text", "text", "text"]);
});

test("an allowed comic CDN URL is fetched only once; redirects and untrusted image URLs fail closed", async (t) => {
  let returnTrustedURL = true;
  const { request, calls } = fixture(t, {
    provider: () => returnTrustedURL ? fixtureImageResponse("url") : Response.json({ data: [{ url: REDIRECT_TO }] }),
    cdn: () => new Response(null, { status: 302, headers: { Location: REDIRECT_TO } }),
  });
  const { ticket } = await makePlan(request);
  await errorResponse(await request(PANEL, post({ ticket, index: 1 })), 5, REDIRECT_TO);
  returnTrustedURL = false;
  await errorResponse(await request(PANEL, post({ ticket, index: 1 })), 5, REDIRECT_TO);
  assert.deepEqual(calls.map(({ target }) => target), ["text", "provider", "cdn", "provider"]);
});
