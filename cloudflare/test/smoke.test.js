import assert from "node:assert/strict";
import { test } from "node:test";
import { FormData, Response } from "miniflare";
import {
  ADMIN_TOKEN, BASE64, CDN_URL, createFixture, GENERATION_LIMIT, GENERATION_TOKEN,
  JPEG, MODEL, PROVIDER_KEY, PROVIDER_URL,
} from "./fixture.mjs";

const ORIGIN = "https://fooocus.example.test";
const SETTINGS = "/api/settings";
const GENERATE = "/generate";
const API = "/v1/images/generations";
const EDITS = "/v1/images/edits";
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const marker = { Origin: ORIGIN, "Sec-Fetch-Site": "same-origin", "X-Fooocus-Request": "1" };
const prompt = "A violet paper landscape";

function fixture(t, options) {
  // A fresh runtime and a transient RateLimit store for each test.
  const { mf, calls } = createFixture(options);
  t.after(() => mf.dispose());
  return {
    calls,
    request: (path, init) => mf.dispatchFetch(`${ORIGIN}${path}`, { ...init, redirect: "manual" }),
  };
}

function api(body = { prompt }, headers, token = GENERATION_TOKEN) {
  return {
    method: "POST",
    headers: { ...bearer(token), "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

function studio(body = new URLSearchParams({ prompt, size: "1024x1024" }), headers) {
  return {
    method: "POST",
    headers: { ...bearer(GENERATION_TOKEN), ...marker, ...headers },
    body,
  };
}

function securityHeaders(response) {
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.equal(response.headers.get("referrer-policy"), "no-referrer");
  assert.equal(response.headers.get("x-frame-options"), "DENY");
  assert.equal(response.headers.has("access-control-allow-origin"), false);
}

async function expectError(response, status, code, type) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { error } = await response.json();
  if (code) {
    assert.equal(error.code, code);
    assert.equal(typeof error.message, "string");
    if (type) assert.equal(error.type, type);
  } else {
    assert.equal(typeof error, "string");
  }
  return error;
}

function expectRedacted(text, ...extra) {
  for (const value of [PROVIDER_KEY, GENERATION_TOKEN, ADMIN_TOKEN, ...extra]) {
    assert.equal(text.includes(value), false, "response must not include raw sensitive details");
  }
}

async function expectFixtureImage(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const { images } = await response.json();
  assert.equal(images.length, 1);
  const prefix = "data:image/jpeg;base64,";
  assert.equal(images[0].data_url.startsWith(prefix), true);
  assert.equal(Buffer.from(images[0].data_url.slice(prefix.length), "base64").equals(JPEG), true);
}

test("public workerd assets and API routes keep their own security headers", async (t) => {
  const { request, calls } = fixture(t);
  const html = await request("/", { headers: { "Sec-Fetch-Mode": "navigate" } });
  assert.equal(html.status, 200);
  assert.match(html.headers.get("content-type"), /^text\/html/);
  assert.equal(html.headers.get("cache-control"), "no-store");
  securityHeaders(html);
  const csp = html.headers.get("content-security-policy");
  for (const policy of ["default-src 'none'", "img-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'"]) {
    assert.ok(csp?.split(";").map((part) => part.trim()).includes(policy), `missing ${policy}`);
  }
  const page = await html.text();
  assert.match(page, /<script[^>]+src="\/static\/studio\.js"/);
  assert.match(page, /<link[^>]+href="\/static\/studio\.css"/);
  expectRedacted(page);
  for (const [path, type] of [["/static/studio.js", /javascript/], ["/static/studio.css", /^text\/css/]]) {
    const asset = await request(path);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get("content-type"), type);
    securityHeaders(asset);
    const text = await asset.text();
    assert.ok(text.length > 0);
    expectRedacted(text);
  }
  assert.equal((await request("/missing-file.css")).status, 404);
  assert.equal((await request("/_headers")).status, 404);
  const settings = await request(SETTINGS, { headers: { "Sec-Fetch-Mode": "navigate" } });
  assert.equal(settings.status, 200);
  assert.equal(settings.headers.get("cache-control"), "no-store");
  securityHeaders(settings);
  assert.deepEqual(await settings.json(), { model: null, edits_enabled: false });
  await expectError(await request("/v1/unknown", { headers: { "Sec-Fetch-Mode": "navigate" } }), 404, "not_found");
  assert.deepEqual(calls, []);
});

test("generation and admin tokens are separate; admin settings are read-only", async (t) => {
  const { request, calls } = fixture(t, { model: MODEL });
  const admin = await request(SETTINGS, { headers: bearer(ADMIN_TOKEN) });
  assert.equal(admin.status, 200);
  const text = await admin.text();
  expectRedacted(text, PROVIDER_URL, "images-fixture.example.test");
  const settings = JSON.parse(text);
  assert.deepEqual(settings, {
    model: MODEL, edits_enabled: false, mode: "compatible", source: "env", base_url: null, has_api_key: true,
  });
  const write = await request(SETTINGS, {
    method: "PUT", headers: { ...marker, ...bearer(ADMIN_TOKEN), "Content-Type": "application/json" },
    body: JSON.stringify({ model: "not-allowed" }),
  });
  assert.equal(write.headers.get("allow"), "GET");
  await expectError(write, 405);
  assert.deepEqual(await (await request(SETTINGS, { headers: bearer(ADMIN_TOKEN) })).json(), settings);
  const wrongRole = await request(API, api(undefined, undefined, ADMIN_TOKEN));
  assert.equal(wrongRole.headers.get("www-authenticate"), "Bearer");
  await expectError(wrongRole, 401, "invalid_api_key", "authentication_error");
  await expectError(await request(SETTINGS, { headers: bearer(GENERATION_TOKEN) }), 401);
  assert.deepEqual(calls, []);
});

test("browser mutation requires the same origin and marker; raw API has no CORS", async (t) => {
  const { request, calls } = fixture(t);
  const crossOrigin = "https://other.example.test";
  for (const headers of [{ Origin: crossOrigin }, { "Sec-Fetch-Site": "same-site" }, { "X-Fooocus-Request": "0" }]) {
    await expectError(await request(GENERATE, studio(undefined, headers)), 403);
  }
  const missing = studio();
  delete missing.headers["X-Fooocus-Request"];
  await expectError(await request(GENERATE, missing), 403);
  await expectError(await request(SETTINGS, { method: "PUT", headers: bearer(ADMIN_TOKEN) }), 403);
  await expectError(await request(SETTINGS, { headers: { ...bearer(ADMIN_TOKEN), Origin: crossOrigin } }), 403);
  await expectError(await request(API, api(undefined, { Origin: crossOrigin })), 403, "origin_forbidden");
  const preflight = await request(API, {
    method: "OPTIONS", headers: { Origin: crossOrigin, "Access-Control-Request-Method": "POST" },
  });
  assert.equal(preflight.headers.has("access-control-allow-origin"), false);
  await expectError(preflight, 405, "method_not_allowed");
  assert.deepEqual(calls, []);
});

test("raw URL and Base64 responses pass through verbatim with no CDN fetch or default model", async (t) => {
  const responses = [
    ` { "data": [{ "url": "${CDN_URL}" }], "created": 42, "metadata": { "fixture": true } }\n`,
    JSON.stringify({ data: [{ b64_json: BASE64 }], created: 43, extra: [true] }),
  ];
  const { request, calls } = fixture(t, {
    provider: () => new Response(responses.shift(), { headers: { "Content-Type": "application/json" } }),
  });
  const fields = [
    '{ "prompt": "fixture", "response_format": "url", "n": 2, "vendor_option": {"style": "warm"} }\n',
    '{ "prompt": "fixture", "response_format": "b64_json", "stream": false, "partial_images": 0 }',
  ];
  for (const body of fields) {
    const expected = responses[0];
    const response = await request(API, api(body, {
      Cookie: `client=${ADMIN_TOKEN}`, Referer: `${ORIGIN}/`, "X-Fixture-Client": GENERATION_TOKEN,
    }));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    securityHeaders(response);
    assert.equal(await response.text() === expected, true, "raw response bytes should be preserved");
  }
  assert.deepEqual(calls.map(({ target }) => target), ["provider", "provider"]);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.url, PROVIDER_URL);
    assert.equal(new URL(call.url).pathname, "/custom/v1/images/generations");
    assert.equal(call.method, "POST");
    assert.equal(call.body, fields[index]);
    assert.equal(call.apiKeyMatches, true);
    assert.equal(call.hasClientHeaders, false);
    assert.equal(call.contentType, "application/json");
    assert.equal(call.accept, "application/json");
  }
});

test("configured default model is added only when absent, including in studio generation", async (t) => {
  const { request, calls } = fixture(t, { model: MODEL });
  for (const fields of [{ prompt, size: "1024x1024" }, { prompt, model: "caller-choice" }]) {
    const response = await request(API, api(fields));
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  await expectFixtureImage(await request(GENERATE, studio()));
  assert.deepEqual(calls.map(({ body }) => JSON.parse(body)), [
    { prompt, size: "1024x1024", model: MODEL }, { prompt, model: "caller-choice" },
    { prompt, size: "1024x1024", n: 1, model: MODEL },
  ]);
  assert.deepEqual(calls.map(({ target }) => target), ["provider", "provider", "provider"]);
});

test("studio resolves only an allowed CDN URL and sends no client or provider credentials", async (t) => {
  const { request, calls } = fixture(t, { bindings: { FOOOCUS_IMAGE_RESPONSE_FORMAT: "url" } });
  const multipart = new FormData();
  multipart.set("prompt", prompt);
  await expectFixtureImage(await request(GENERATE, studio(multipart, {
    Cookie: `client=${ADMIN_TOKEN}`, Referer: `${ORIGIN}/`, "X-Fixture-Client": GENERATION_TOKEN,
  })));
  assert.deepEqual(calls.map(({ target }) => target), ["provider", "cdn"]);
  assert.deepEqual(JSON.parse(calls[0].body), { prompt, n: 1, response_format: "url" });
  const cdn = calls[1];
  assert.equal(cdn.method, "GET");
  assert.equal(cdn.url, CDN_URL);
  assert.equal(cdn.hasAuthorization, false);
  assert.equal(cdn.hasClientHeaders, false);
  assert.equal(cdn.hasCredentialInHeaders, false);
  assert.match(cdn.accept, /image\/jpeg/);
});

test("provider and CDN redirects are not followed; upstream failure details are redacted", async (t) => {
  const redirectTo = "https://not-mocked.example.test/never-follow";
  const rawError = `untrusted upstream stack details ${PROVIDER_KEY}`;
  const replies = [
    () => new Response(null, { status: 307, headers: { Location: redirectTo } }),
    () => Response.json({ error: { message: rawError } }, { status: 422 }),
    () => Response.json({ data: [{ url: CDN_URL }] }),
    () => Response.json({ data: [{ url: redirectTo }] }),
    () => Response.json({ data: [{ url: CDN_URL }], metadata: { echo: GENERATION_TOKEN } }),
  ];
  const { request, calls } = fixture(t, {
    provider: () => replies.shift()(),
    cdn: () => new Response(null, { status: 302, headers: { Location: redirectTo } }),
  });
  for (const [status, code] of [[502, "upstream_unavailable"], [422, "upstream_rejected_request"]]) {
    const response = await request(API, api());
    assert.equal(response.headers.has("location"), false);
    const error = await expectError(response, status, code);
    expectRedacted(error.message, rawError, redirectTo);
  }
  await expectError(await request(GENERATE, studio()), 502); // CDN redirect
  await expectError(await request(GENERATE, studio()), 502); // Host not on allowlist
  const echoed = await expectError(await request(API, api()), 502, "invalid_upstream_response");
  expectRedacted(echoed.message);
  assert.deepEqual(calls.map(({ target }) => target), ["provider", "provider", "provider", "cdn", "provider", "provider"]);
});

test("rejects bad inputs, streaming, edits, and oversized bodies before egress", async (t) => {
  const { request, calls } = fixture(t);
  await expectError(await request(API, api("{")), 400, "invalid_json");
  await expectError(await request(API, api({ prompt: " " })), 400, "invalid_prompt");
  for (const [fields, code, param] of [
    [{ stream: true }, "unsupported_stream", "stream"],
    [{ partial_images: 1 }, "unsupported_partial_images", "partial_images"],
  ]) {
    const error = await expectError(await request(API, api({ prompt, ...fields })), 400, code);
    assert.equal(error.param, param);
  }
  await expectError(await request(EDITS, api()), 400, "unsupported_image_edits");
  const tooBig = "a".repeat(64 * 1024 + 1);
  await expectError(await request(API, api({ prompt: tooBig })), 413, "request_too_large");
  const chunked = new ReadableStream({
    start(controller) {
      const half = new Uint8Array(32 * 1024 + 1).fill(97);
      controller.enqueue(half);
      controller.enqueue(half);
      controller.close();
    },
  });
  await expectError(await request(API, { ...api(), body: chunked, duplex: "half" }), 413, "request_too_large");
  const invalidForm = new URLSearchParams({ prompt, size: "1x1" });
  await expectError(await request(GENERATE, studio(invalidForm)), 400);
  assert.deepEqual(calls, []);
});

test("malformed provider JSON, non-raster images and provider response caps fail safely", async (t) => {
  const { request, calls } = fixture(t, {
    provider: ({ body }) => {
      const mode = JSON.parse(body).prompt;
      if (mode === "bad JSON") return new Response("{", { headers: { "Content-Type": "application/json" } });
      if (mode === "oversized response") {
        // No Content-Length: enforce the limit on bytes actually read.
        let count = 0;
        const chunk = new Uint8Array(1024 * 1024).fill(32);
        const stream = new ReadableStream({
          pull(controller) {
            if (count++ < 25) controller.enqueue(chunk);
            else controller.close();
          },
        });
        return new Response(stream, { headers: { "Content-Type": "application/json" } });
      }
      const image = mode === "oversized image" ? "AAAA".repeat(Math.ceil((8 * 1024 * 1024 + 1) / 3)) : "bm90IGFuIGltYWdl";
      return Response.json({ data: [{ b64_json: image }] });
    },
  });
  await expectError(await request(API, api({ prompt: "bad JSON" })), 502, "invalid_upstream_response");
  await expectError(await request(API, api({ prompt: "oversized response" })), 502, "upstream_response_too_large");
  for (const mode of ["bad image", "oversized image"]) {
    await expectError(await request(GENERATE, studio(new URLSearchParams({ prompt: mode }))), 502);
  }
  assert.deepEqual(calls.map(({ target }) => target), Array(4).fill("provider"));
});

test("malformed upstream configuration fails closed", async (t) => {
  const unexpected = "https://images-fixture.example.test/custom/v1/?unwanted=query";
  const { request, calls } = fixture(t, { bindings: { OPENAI_BASE_URL: unexpected } });
  const error = await expectError(await request(API, api()), 503, "upstream_not_configured");
  expectRedacted(error.message, unexpected);
  assert.deepEqual(calls, []);
});

test("native RateLimit admits a fresh quota and rejects further generation without egress", async (t) => {
  const { request, calls } = fixture(t, { provider: () => Response.json({ data: [{ url: CDN_URL }] }) });
  for (let i = 0; i < GENERATION_LIMIT; i++) {
    const response = await request(API, api());
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
  await expectError(await request(API, api()), 429, "rate_limited", "rate_limit_error");
  await expectError(await request(GENERATE, studio()), 429);
  assert.deepEqual(calls.map(({ target }) => target), Array(GENERATION_LIMIT).fill("provider"));
});
