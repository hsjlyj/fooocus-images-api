import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { FormData } from "miniflare";
import { createFixture, GENERATION_TOKEN, ADMIN_TOKEN, JPEG, MODEL, EDITS_URL, PROVIDER_URL, TEXT_URL } from "./fixture.mjs";
import { LONG_SOURCE, LONG_TXT, REVIEWED_PROP, longOutline, longScenario, taggedJPEG } from "./fixtures/long-work.mjs";

const ORIGIN = "https://long-work.example.test";
const scope = (work = randomUUID()) => ({ work, chapter: randomUUID(), scene: randomUUID(), page: randomUUID() });
const hours = (n) => n * 60 * 60 * 1000;
const SEAL = /^\d{13}\.[A-Za-z0-9_-]{43}$/u;

function setup(t, { reference = true, bindings, origin = ORIGIN } = {}) {
  const { control, ...providers } = longScenario(JPEG);
  const token = bindings?.FOOOCUS_GENERATION_TOKEN ?? GENERATION_TOKEN;
  const { mf, calls } = createFixture({
    comic: true, model: MODEL, longControl: control, ...providers,
    bindings: { FOOOCUS_COMIC_REFERENCE_MODE: reference ? "edits" : "off", ...bindings },
  });
  t.after(() => mf.dispose());
  const request = (path, init) => mf.dispatchFetch(`${origin}${path}`, { redirect: "manual", ...init });
  const send = (name, body, { auth = token, headers = {} } = {}) => {
    const form = body instanceof FormData;
    return request(`/api/comic/work-${name}`, { method: "POST", body: form ? body : JSON.stringify(body), headers: {
      Origin: origin, "Sec-Fetch-Site": "same-origin", "X-Fooocus-Request": "1", Cookie: `test=${ADMIN_TOKEN}`,
      ...(auth && { Authorization: `Bearer ${auth}` }), ...(!form && { "Content-Type": "application/json" }), ...headers,
    } });
  };
  async function clock(ms) {
    const response = await request("/api/_local-fixture/clock", { method: "POST", body: JSON.stringify({ ms }) });
    assert.equal(response.status, 200);
  }
  return { calls, clock, send, request };
}

async function jsonOK(response) {
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(response.headers.get("cache-control"), "no-store");
  return JSON.parse(text);
}

async function rejects(response, code, status) {
  const text = await response.text();
  assert.equal(response.status, status, text);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.has("location"), false);
  assert.equal(JSON.parse(text).error.code, code);
  for (const privateText of [GENERATION_TOKEN, ADMIN_TOKEN, EDITS_URL, TEXT_URL, LONG_SOURCE[0]]) assert.ok(!text.includes(privateText));
}

function form(fields) {
  const data = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (key === "reference") data.set(key, value, "local.jpg");
    else data.set(key, key === "spec" ? JSON.stringify(value) : String(value));
  }
  return data;
}

async function draftPage(send, ids, novel, previous = "") {
  return jsonOK(await send("plan", { scope: ids, novel, previous, style: "clear-line" }));
}

async function approvePage(send, ids, draft, plan, cast) {
  const approved = await jsonOK(await send("approve", { scope: ids, draft, plan, cast }));
  assert.match(approved.proof, SEAL);
  return { scope: ids, basis: draft.basis, cast, ...approved };
}

async function candidate(send, spec) {
  const response = await send("reference", { spec });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  const reference = new Blob([await response.arrayBuffer()], { type: "image/jpeg" });
  const proof = response.headers.get("x-comic-reference-candidate");
  assert.match(proof, SEAL);
  return { spec, reference, proof };
}

async function review(send, reference) {
  const { proof } = await jsonOK(await send("approve-reference", form(reference)));
  assert.match(proof, SEAL);
  return { ...reference, proof };
}

async function assertRaster(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "image/jpeg");
  assert.equal(response.headers.get("cache-control"), "no-store");
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  return bytes;
}

const rolesFor = ({ characters }) => characters.map(({ id }) => ({ id, role: randomUUID(), look: randomUUID() }));
const membersFor = ({ characters }, cast) => characters.map(({ name, appearance, lookVersion: label }, i) =>
  ({ role: cast[i].role, look: cast[i].look, name, appearance, label }));
const media = (bytes, type = "image/jpeg") => new Blob([bytes], { type });
const panel = ({ spec, reference }, referenceTicket, ticket, index) => form({ ticket, index, spec, reference, referenceTicket });

test("works routes enforce access and send only the bounded requested original and provided continuity to the text provider", async (t) => {
  const { send, calls, request } = setup(t);
  const asset = await request("/comic/works/");
  assert.equal(asset.status, 200);
  assert.equal(asset.headers.get("Cache-Control"), "no-store");
  assert.match(await asset.text(), /id="comic-works-app"/u);
  const chapter2 = { novel: LONG_SOURCE[3], previous: REVIEWED_PROP };
  await rejects(await send("outline", chapter2, { auth: null }), "invalid_api_key", 401);
  await rejects(await send("outline", chapter2, { headers: { Origin: "https://other.example.test" } }), "origin_forbidden", 403);
  await rejects(await send("outline", chapter2, { headers: { "X-Fooocus-Request": "" } }), "origin_forbidden", 403);
  await rejects(await send("outline", { ...chapter2, novel: "小".repeat(1801) }), "invalid_novel", 400);
  await rejects(await send("outline", { ...chapter2, previous: "小".repeat(1801) }), "invalid_previous", 400);
  await rejects(await send("outline", { ...chapter2, novel: GENERATION_TOKEN }), "sensitive_novel", 400);
  await rejects(await send("outline", { ...chapter2, title: "多余字段" }), "invalid_work_request", 400);
  assert.equal(calls.length, 0);
  assert.deepEqual(await jsonOK(await send("outline", chapter2)), longOutline(3));
  const ids = scope();
  const { draft, plan } = await draftPage(send, ids, chapter2.novel, chapter2.previous);
  const cast = rolesFor(plan);
  assert.equal(plan.panels.length, 4);
  assert.equal(draft.hasPrevious, true);
  await rejects(await send("approve", { scope: scope(), draft, plan, cast }), "invalid_work_proof", 409);
  const approved = await approvePage(send, ids, draft, plan, cast);
  assert.ok((await jsonOK(await send("renew", approved))).ticket);
  assert.deepEqual(calls.map(({ url }) => url), [TEXT_URL, TEXT_URL]);
  for (const { body, apiKeyMatches, hasClientHeaders } of calls) {
    assert.deepEqual(JSON.parse(JSON.parse(body).messages[1].content), chapter2);
    assert.ok(!body.includes(LONG_TXT));
    assert.equal(apiKeyMatches, true);
    assert.equal(hasClientHeaders, false);
  }
});

test("real short tickets expire; original approved proofs and single-image bytes renew across chapters without regeneration", async (t) => {
  const { send, calls, clock } = setup(t);
  const ids = scope();
  const page1 = await draftPage(send, ids, LONG_SOURCE[0]);
  const cast = rolesFor(page1.plan);
  const first = await approvePage(send, ids, page1.draft, page1.plan, cast);
  const nextIds = scope(ids.work);
  const page2 = await draftPage(send, nextIds, LONG_SOURCE[3], REVIEWED_PROP);
  const second = await approvePage(send, nextIds, page2.draft, page2.plan, cast);
  const { ticket: oldTicket } = await jsonOK(await send("renew", first));
  const members = membersFor(first.plan, cast);
  const spec = { work: ids.work, reference: randomUUID(), style: first.plan.styleId, members: [members[0]] };
  const fresh = await candidate(send, spec);
  await rejects(await send("renew-reference", form(fresh)), "invalid_work_proof", 409);
  const solo = await review(send, fresh);
  await rejects(await send("approve-reference", form(solo)), "invalid_work_proof", 409);
  const pair = await review(send, await candidate(send, { ...spec, reference: randomUUID(), members: [...members].reverse() }));
  const { ticket: oldRefTicket } = await jsonOK(await send("renew-reference", form(solo)));
  await assertRaster(await send("panel", panel(solo, oldRefTicket, oldTicket, 1)));
  await clock(hours(2) + 1000);
  const beforeRenew = calls.length;
  await rejects(await send("panel", panel(solo, oldRefTicket, oldTicket, 1)), "work_ticket_expired", 409);
  const { ticket: renewed } = await jsonOK(await send("renew", second));
  const { ticket: renewedRef } = await jsonOK(await send("renew-reference", form(solo)));
  const { ticket: pairTicket } = await jsonOK(await send("renew-reference", form(pair)));
  await rejects(await send("panel", panel(solo, oldRefTicket, renewed, 1)), "work_ticket_expired", 409);
  await rejects(await send("panel", { ticket: renewed, index: 1 }), "work_reference_required", 409);
  await rejects(await send("panel", panel(pair, pairTicket, renewed, 1)), "invalid_work_reference", 409);
  await rejects(await send("panel", panel(solo, renewedRef, renewed, 2)), "invalid_work_reference", 409);
  await rejects(await send("panel", panel(solo, renewedRef, renewed, 4)), "invalid_work_request", 400);
  const changed = { ...solo, reference: media(taggedJPEG(JPEG, "other original")) };
  await rejects(await send("panel", panel(changed, renewedRef, renewed, 1)), "invalid_work_reference", 409);
  await rejects(await send("renew-reference", form(changed)), "invalid_work_proof", 409);
  const bogus = { ...solo, reference: media("<svg/>", "image/jpeg") };
  await rejects(await send("renew-reference", form(bogus)), "invalid_work_reference", 409);
  const mismatched = { ...solo, spec: { ...spec, work: randomUUID() } };
  await rejects(await send("panel", panel(mismatched, renewedRef, renewed, 1)), "invalid_work_reference", 409);
  for (const field of ["role", "look"]) {
    const wrongSpec = { ...spec, members: [{ ...members[0], [field]: randomUUID() }] };
    await rejects(await send("panel", panel({ ...solo, spec: wrongSpec }, renewedRef, renewed, 1)), "invalid_work_reference", 409);
  }
  await rejects(await send("renew", { ...second, cast: cast.map((item) => ({ ...item, look: randomUUID() })) }), "invalid_work_proof", 409);
  assert.equal(calls.length, beforeRenew);
  await assertRaster(await send("panel", panel(solo, renewedRef, renewed, 3)));
  await assertRaster(await send("panel", panel(pair, pairTicket, renewed, 2)));
  await assertRaster(await send("panel", { ticket: renewed, index: 4 }));
  assert.deepEqual(calls.slice(beforeRenew).map(({ url }) => url), [EDITS_URL, EDITS_URL, PROVIDER_URL]);
  const editCalls = calls.filter(({ target }) => target === "edits");
  for (const [i, call] of editCalls.entries()) {
    assert.ok(call.apiKeyMatches && !call.hasClientHeaders);
    assert.deepEqual(call.parts.filter((part) => part.bytes).map(({ field, bytes }) => ({ field, bytes })),
      [{ field: "image", bytes: Buffer.from(await (i < 2 ? solo : pair).reference.arrayBuffer()) }]);
    assert.deepEqual(call.parts.map(({ field }) => field).sort(), ["image", "model", "n", "prompt"]);
  }
  const rotation = setup(t, { bindings: { FOOOCUS_GENERATION_TOKEN: `${GENERATION_TOKEN}-rotated` } });
  await rejects(await rotation.send("renew", second), "invalid_work_proof", 409);
  assert.equal(rotation.calls.length, 0);
  const otherOrigin = setup(t, { origin: "https://other-deployment.example.test" });
  await rejects(await otherOrigin.send("renew", second), "invalid_work_proof", 409);
  assert.equal(otherOrigin.calls.length, 0);
  await clock(hours(365 * 24) + 1000);
  await rejects(await send("renew", second), "work_proof_expired", 409);
  await rejects(await send("renew-reference", form(solo)), "work_proof_expired", 409);
});

test("default prompt mode creates no reference and permits a single panel after approval", async (t) => {
  const { send, calls } = setup(t, { reference: false });
  const ids = scope();
  const { draft, plan } = await draftPage(send, ids, LONG_SOURCE[0]);
  const cast = rolesFor(plan);
  const spec = { work: ids.work, reference: randomUUID(), style: plan.styleId, members: membersFor(plan, cast).slice(0, 1) };
  await rejects(await send("reference", { spec }), "work_reference_disabled", 409);
  const approved = await approvePage(send, ids, draft, plan, cast);
  const { ticket } = await jsonOK(await send("renew", approved));
  assert.deepEqual(calls.map(({ target }) => target), ["text"]);
  await assertRaster(await send("panel", { ticket, index: 1 }));
  assert.deepEqual(calls.map(({ target }) => target), ["text", "provider"]);
});
