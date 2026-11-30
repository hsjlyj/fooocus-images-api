import { createFixture, fixtureImageResponse, HOST, MODEL, PREVIEW_PORT } from "./fixture.mjs";
import { URL_PANEL_SCENE } from "./fixtures/comic.mjs";

const { mf } = createFixture({
  port: PREVIEW_PORT, model: MODEL, delayMs: 350, record: false, comic: true,
  bindings: { FOOOCUS_COMIC_REFERENCE_MODE: "edits" },
  provider: ({ body }) => {
    const { prompt, response_format } = JSON.parse(body);
    return fixtureImageResponse(prompt?.includes(URL_PANEL_SCENE) ? "url" : response_format);
  },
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
    console.log(`LOCAL TEST FIXTURE - NOT AI GENERATED ready at http://${HOST}:${PREVIEW_PORT}/`);
    console.log("Offline fixture: all Worker egress is mocked or blocked.");
    console.log(`Comic preview: http://${HOST}:${PREVIEW_PORT}/comic/`);
  }
} catch {
  if (!stopping) {
    process.exitCode = 1;
    console.error("Could not start local fixture preview.");
    await stop();
  }
}
