import { ComicError, drawComic, mediaType, readBlob, readRaster } from "./comic-render.js";

const byId = (id) => document.getElementById(`comic-${id}`);
const ui = Object.fromEntries([
  "form", "text", "text-hint", "count", "style", "style-description", "token", "submit", "capability",
  "plan-error", "active-style", "active-mode", "status", "reference", "reference-status", "reference-retry",
  "panels", "preview", "empty", "canvas", "preview-error", "transcript", "transcript-content", "export",
  "download", "download-hint", "export-error",
].map((id) => [id, byId(id)]));

const path = "/api/comic/";
const validToken = /^[A-Za-z0-9_-]{32,256}$/;
const badResponse = "漫画接口没有返回可用的数据。";
const consistency = "画风或参考图只能引导模型，不能保证每一格的人物外观一致。";
let options;
let styles = new Map();
let session;
let operation;
let downloadURL;

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

function setError(node, message = "") {
  node.hidden = !message;
  setText(node, message);
}

function setStatus(stage, message) {
  ui.status.dataset.stage = stage;
  setText(ui.status, message);
}

function disable(node, value) {
  node.setAttribute("aria-disabled", String(Boolean(value)));
}

function messageFor(error, fallback) {
  return error instanceof ComicError ? error.message : fallback;
}

async function responseJSON(response, limit = 128 * 1024) {
  if (mediaType(response) !== "application/json") {
    void response.body?.cancel().catch(() => {});
    throw new ComicError(badResponse);
  }
  const blob = await readBlob(response, limit, badResponse);
  try {
    return JSON.parse(await blob.text());
  } catch {
    throw new ComicError(badResponse);
  }
}

async function request(endpoint, body, token) {
  const headers = { Accept: endpoint === "panel" || endpoint === "reference" ? "image/png, image/jpeg, image/webp" : "application/json" };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
    headers["X-Fooocus-Request"] = "1";
  }
  if (body && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path + endpoint, {
      method: body ? "POST" : "GET", body, headers, signal: operation?.signal,
      mode: "same-origin", credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer",
    });
  } catch {
    throw new ComicError(operation?.signal.aborted ? "请求因离开页面而中断，可手动重试。" : "无法连接漫画接口，请检查网络后重试。");
  }
  if (!response.ok) {
    const known = { 401: "生图访问令牌无效，请重新输入。", 429: "请求过于频繁，请稍后手动重试。" };
    const data = await responseJSON(response, 8 * 1024).catch(() => null);
    let message = known[response.status] ?? data?.error?.message;
    if (typeof message !== "string" || !message.trim() || message.length > 240) message = `漫画接口请求失败（HTTP ${response.status}），请稍后重试。`;
    throw new ComicError(token ? message.replaceAll(token, "［已隐藏］") : message);
  }
  return response;
}

function updateCount() {
  let count = 0;
  for (const point of ui.text.value.trim()) count++;
  const max = options?.limits.maxNovel;
  ui.count.textContent = max ? `${count} / ${max} 字` : `${count} 字`;
  ui.count.dataset.over = String(Boolean(max && count > max));
  return count;
}

function updateStyleDescription() {
  setText(ui["style-description"], styles.get(ui.style.value)?.description || "根据故事选择画风。");
}

async function loadOptions() {
  try {
    const data = await responseJSON(await request("options"));
    if (typeof data?.enabled !== "boolean" || ![null, "prompt", "reference"].includes(data.mode) ||
        (data.enabled && !data.mode) || !Array.isArray(data.styles) || data.styles[0]?.id !== "auto" ||
        !data.styles.every((style) => typeof style?.id === "string" && typeof style.name === "string" && typeof style.description === "string") ||
        !["minNovel", "maxNovel", "maxCharacters", "minPanels", "maxPanels"].every((key) => Number.isInteger(data.limits?.[key]))) {
      throw new ComicError(badResponse);
    }
    options = data;
    styles = new Map(data.styles.map((style) => [style.id, style]));
    ui.style.replaceChildren(...data.styles.map((style) => new Option(style.id === "auto" ? "自动" : style.name, style.id)));
    ui.style.value = "auto";
    ui.style.disabled = !data.enabled;
    ui.submit.disabled = !data.enabled;
    ui.capability.dataset.enabled = String(data.enabled);
    ui.capability.textContent = !data.enabled ? "漫画生成未启用：提示词与参考图模式均不可用。" : data.mode === "reference" ?
      `参考图模式已启用：有角色时先绘制参考图，无角色的分镜仅用提示词。${consistency}` :
      `提示词模式已启用；不生成或使用参考图。人物外观通过文字描述传递。${consistency}`;
    ui["text-hint"].textContent = `请输入 ${data.limits.minNovel}–${data.limits.maxNovel} 字，建议选一段情节完整、人物不太多的片段。`;
    updateCount();
    updateStyleDescription();
  } catch {
    ui.capability.dataset.enabled = "false";
    ui.capability.textContent = "无法读取漫画功能配置。请检查网络或部署设置后刷新页面。";
  }
}

function commitPlan(data, selected, token) {
  const { plan, ticket, mode } = data ?? {};
  if (plan?.version !== 1 || typeof plan.title !== "string" || !plan.title.trim() || typeof plan.visualStyle !== "string" ||
      plan.styleId !== selected || typeof ticket !== "string" || !ticket || !["prompt", "reference"].includes(mode) ||
      !Array.isArray(plan.characters) || plan.characters.length > options.limits.maxCharacters ||
      !plan.characters.every((item) => typeof item?.id === "string" && typeof item.name === "string" && typeof item.appearance === "string") ||
      !Array.isArray(plan.panels) || plan.panels.length < options.limits.minPanels || plan.panels.length > options.limits.maxPanels ||
      !plan.panels.every((panel, i) => panel?.id === i + 1 && ["wide", "regular"].includes(panel.layout) &&
        typeof panel.scene === "string" && Array.isArray(panel.characters) && Array.isArray(panel.text) && panel.text.length <= 3 &&
        panel.text.every((item) => ["dialogue", "caption"].includes(item?.kind) && typeof item.text === "string"))) {
    throw new ComicError(badResponse);
  }
  const needsReference = mode === "reference" && plan.characters.length > 0;
  const names = new Map(plan.characters.map(({ id, name }) => [id, name]));
  const panels = plan.panels.map((panel) => ({ ...panel, state: "pending", needsReference: needsReference && panel.characters.length > 0 }));
  if (session) for (const panel of session.panels) panel.bitmap?.close();
  session = { plan, ticket, mode, token, names, panels, reference: { state: needsReference ? "pending" : "skipped", attempts: 0 } };
  const chosenName = styles.get(selected).name;
  ui["active-style"].hidden = false;
  ui["active-style"].textContent = `当前画风：${selected === "auto" ? `自动${plan.visualStyle ? ` · ${plan.visualStyle}` : ""}` : chosenName}`;
  ui["active-mode"].hidden = false;
  ui["active-mode"].textContent = mode === "reference" ? `本页使用参考图模式。${consistency}` : `本页使用提示词模式，不使用角色参考图。${consistency}`;
  ui.reference.hidden = ui.panels.hidden = ui.transcript.hidden = ui.export.hidden = false;
  ui.transcript.open = false;
  setError(ui["export-error"]);
  buildPanelControls();
  buildTranscript();
  sync();
  drawPreview();
  return session;
}

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function buildPanelControls() {
  ui.panels.replaceChildren(...session.panels.map((panel) => {
    const item = element("li", "", "panel-state");
    item.dataset.panelIndex = String(panel.id);
    const label = panel.layout === "wide" ? "宽格" : "常规格";
    const title = element("strong", `第 ${panel.id} 格 · ${label}`);
    const status = element("p", "", "panel-state-text");
    status.id = `comic-panel-${panel.id}-status`;
    const button = element("button", "", "secondary");
    button.type = "button";
    button.dataset.action = "retry-panel";
    button.setAttribute("aria-describedby", status.id);
    item.append(title, status, button);
    panel.controls = { item, status, button };
    return item;
  }));
}

function buildTranscript() {
  const heading = element("h3", session.plan.title);
  const list = element("ol");
  for (const panel of session.panels) {
    const item = element("li");
    item.append(element("strong", `第 ${panel.id} 格 · ${panel.layout === "wide" ? "宽格" : "常规格"}`));
    item.append(element("p", `画面：${panel.scene}`));
    if (panel.text.length) {
      const dialogue = element("ul");
      for (const entry of panel.text) {
        const label = entry.kind === "caption" ? "旁白" : (session.names.get(entry.speaker) ?? "对白");
        dialogue.append(element("li", `${label}：${entry.text}`));
      }
      item.append(dialogue);
    }
    list.append(item);
  }
  ui["transcript-content"].replaceChildren(heading, list);
}

function panelState(panel) {
  return panel.state === "pending" && panel.needsReference && session.reference.state === "error" ? "blocked" : panel.state;
}

function placeholder(panel) {
  return { pending: "等待绘制", blocked: "等待角色参考图", rendering: "正在绘制", error: "绘制失败", ready: "已完成" }[panelState(panel)];
}

function sync() {
  disable(ui.submit, operation);
  if (!session) return;
  const { reference, panels, mode } = session;
  const refLabel = {
    skipped: mode === "reference" ? "本页没有角色，无需参考图。" : "提示词模式不使用参考图。",
    pending: "等待绘制参考图。",
    rendering: "正在绘制参考图…",
    ready: "已生成；含角色的分镜会使用同一张参考图。",
    error: `生成失败：${reference.error ?? "未收到参考图。"} 含角色的分镜仍在等待参考图，不会降级为提示词模式。`,
  };
  ui.reference.dataset.state = reference.state;
  setText(ui["reference-status"], refLabel[reference.state]);
  const refRetry = ui["reference-retry"];
  const refHadFocus = document.activeElement === refRetry;
  refRetry.hidden = reference.state !== "error" && !(reference.state === "rendering" && reference.attempts > 1);
  disable(refRetry, operation);
  if (refRetry.hidden && refHadFocus) ui.status.focus({ preventScroll: true });
  for (const panel of panels) {
    const state = panelState(panel);
    const { item, status, button } = panel.controls;
    item.dataset.state = state;
    const detail = state === "error" ? `绘制失败：${panel.error}${panel.bitmap ? " 已保留上一张插图。" : ""}` :
      state === "rendering" && panel.bitmap ? "正在重新绘制，当前插图保留。" : placeholder(panel);
    setText(status, detail);
    button.hidden = !panel.attempts || (state === "rendering" && panel.attempts === 1) || ["pending", "blocked"].includes(state);
    const action = state === "error" || state === "rendering" && panel.retrying ? "重试" : "重新生成";
    setText(button, action);
    button.setAttribute("aria-label", `${action}第 ${panel.id} 格`);
    disable(button, operation);
  }
  const count = panels.filter((panel) => panel.bitmap).length;
  ui.preview.dataset.state = session.previewError ? "error" : count === panels.length ? "complete" : count ? "partial" : "planned";
  disable(ui.download, operation || !count || session.previewError);
  setText(ui["download-hint"], session.previewError ? "当前排版无法导出。" : !count ? "至少完成一格后即可下载。" :
    count === panels.length ? "下载包含所有插图和正文的完整画布。" : "会下载整页校样；尚未完成的分镜保留占位。");
}

function drawPreview() {
  try {
    drawComic(ui.canvas, session.plan, session.names, session.panels, placeholder);
    session.previewError = "";
    ui.canvas.hidden = false;
    ui.empty.hidden = true;
  } catch (error) {
    ui.canvas.width = ui.canvas.height = 1;
    ui.canvas.hidden = true;
    ui.empty.hidden = true;
    session.previewError = messageFor(error, "无法绘制整页预览。仍可阅读分镜文字稿。");
  }
  setError(ui["preview-error"], session.previewError);
  sync();
}

function summarize() {
  const { panels, reference } = session;
  const count = panels.filter((panel) => panel.bitmap).length;
  const trouble = reference.state === "error" || panels.some((panel) => panel.state === "error");
  if (count === panels.length && !trouble) setStatus("complete", `全部 ${count} 格绘制完成。${session.previewError ? "整页排版错误见下方。" : "可下载整页 PNG。"}`);
  else if (trouble) setStatus(count ? "partial" : "error", `已完成 ${count} / ${panels.length} 格。${count ? "已完成的插图会保留；" : ""}请按下方提示手动重试。`);
  else setStatus("partial", `已完成 ${count} / ${panels.length} 格。`);
}

async function paintReference(current, token) {
  const ref = current.reference;
  ref.state = "rendering";
  ref.attempts++;
  setStatus("reference", "正在生成角色参考图，完成后再绘制分镜…");
  sync();
  try {
    const response = await request("reference", { ticket: current.ticket }, token);
    const proof = response.headers.get("X-Comic-Reference-Proof");
    if (!proof) {
      void response.body?.cancel().catch(() => {});
      throw new ComicError("参考图缺少校验信息，无法用于后续分镜。");
    }
    const { blob, bitmap } = await readRaster(response, 440);
    bitmap.close();
    operation.signal.throwIfAborted();
    Object.assign(ref, { blob, proof, state: "ready" });
    current.token = token;
  } catch (error) {
    ref.state = "error";
    ref.error = messageFor(error, "参考图未能生成，请重试。");
  }
  sync();
  drawPreview();
}

async function paintPanel(current, panel, token) {
  panel.retrying = panel.state === "error";
  panel.state = "rendering";
  panel.attempts = (panel.attempts ?? 0) + 1;
  setStatus("panel", `正在生成第 ${panel.id} / ${current.panels.length} 格，已完成 ${current.panels.filter((item) => item.bitmap).length} 格。`);
  drawPreview();
  try {
    let body = { ticket: current.ticket, index: panel.id };
    if (panel.needsReference) {
      const { blob, proof } = current.reference;
      body = new FormData();
      body.set("ticket", current.ticket);
      body.set("index", String(panel.id));
      body.set("reference", blob, `reference.${{ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[blob.type]}`);
      body.set("proof", proof);
    }
    const { bitmap } = await readRaster(await request("panel", body, token), panel.layout === "wide" ? 832 : 440);
    if (operation.signal.aborted) {
      bitmap.close();
      throw new ComicError("请求因离开页面而中断，可手动重试。");
    }
    panel.bitmap?.close();
    panel.bitmap = bitmap;
    panel.state = "ready";
    current.token = token;
  } catch (error) {
    panel.state = "error";
    panel.error = messageFor(error, "未能绘制此分镜，请手动重试。");
  }
  drawPreview();
}

async function paintPending(current, token) {
  for (const panel of current.panels) {
    if (operation.signal.aborted) {
      for (const waiting of current.panels) {
        if (waiting.state === "pending" && (!waiting.needsReference || current.reference.state === "ready")) {
          waiting.state = "error";
          waiting.attempts = 1;
          waiting.error = "已中断，尚未发出绘制请求。";
        }
      }
      drawPreview();
      break;
    }
    if (panel.state === "pending" && (!panel.needsReference || current.reference.state === "ready")) await paintPanel(current, panel, token);
  }
  summarize();
}

function takeToken() {
  const entered = ui.token.value.trim();
  const token = entered || session?.token;
  if (!validToken.test(token ?? "")) {
    setError(ui["plan-error"], "请输入有效的生图访问令牌（32–256 位字母、数字、短横线或下划线）。");
    ui.token.focus();
    return;
  }
  ui.token.value = "";
  return token;
}

async function run(action) {
  if (operation) return;
  operation = new AbortController();
  sync();
  try {
    await action();
  } finally {
    operation = undefined;
    sync();
  }
}

ui.text.addEventListener("input", updateCount);
ui.style.addEventListener("change", updateStyleDescription);
ui.form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!options?.enabled || operation) return;
  const novel = ui.text.value.trim();
  const count = updateCount();
  const { minNovel, maxNovel } = options.limits;
  if (count < minNovel || count > maxNovel) {
    setError(ui["plan-error"], `小说片段需要 ${minNovel}–${maxNovel} 字，当前 ${count} 字。`);
    ui.text.focus();
    return;
  }
  const style = ui.style.value;
  if (!styles.has(style)) return;
  const token = takeToken();
  if (!token) return;
  setError(ui["plan-error"]);
  void run(async () => {
    setStatus("planning", session ? "正在规划新故事；当前校样暂时保留。" : "正在规划分镜、人物与对白…");
    let current;
    try {
      const response = await request("plan", { novel, style }, token);
      const data = await responseJSON(response);
      operation.signal.throwIfAborted();
      current = commitPlan(data, style, token);
    } catch (error) {
      setError(ui["plan-error"], `分镜规划失败：${messageFor(error, "无法完成规划，请检查网络后重试。")}`);
      setStatus("error", session ? "新分镜未能规划，上一页漫画、文字稿及可用下载均已保留。" : "未能规划分镜，尚未生成漫画。");
      return;
    }
    if (current.reference.state === "pending") await paintReference(current, token);
    await paintPending(current, token);
  });
});

ui["reference-retry"].addEventListener("click", () => {
  if (operation || session?.reference.state !== "error") return;
  const token = takeToken();
  if (!token) return;
  setError(ui["plan-error"]);
  const current = session;
  void run(async () => {
    await paintReference(current, token);
    await paintPending(current, token);
  });
});

ui.panels.addEventListener("click", (event) => {
  const button = event.target.closest('[data-action="retry-panel"]');
  if (operation || !button || !session) return;
  const panel = session.panels[Number(button.closest("[data-panel-index]").dataset.panelIndex) - 1];
  if (!panel || !["ready", "error"].includes(panel.state)) return;
  const token = takeToken();
  if (!token) return;
  setError(ui["plan-error"]);
  const current = session;
  void run(async () => {
    await paintPanel(current, panel, token);
    summarize();
  });
});

function clearDownload() {
  if (downloadURL) URL.revokeObjectURL(downloadURL);
  downloadURL = undefined;
}

ui.download.addEventListener("click", () => {
  if (ui.download.getAttribute("aria-disabled") === "true") return;
  setError(ui["export-error"]);
  void run(async () => {
    const previous = { stage: ui.status.dataset.stage, text: ui.status.textContent };
    setStatus("export", "正在准备整页 PNG…");
    try {
      // Use the existing backing store; do not create a second full-size canvas for export.
      const blob = await new Promise((resolve) => ui.canvas.toBlob(resolve, "image/png"));
      operation.signal.throwIfAborted();
      if (!blob?.size || blob.type !== "image/png") throw new Error();
      clearDownload();
      const url = URL.createObjectURL(blob);
      downloadURL = url;
      const link = element("a");
      link.href = url;
      link.download = "comic-page.png";
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => { if (downloadURL === url) clearDownload(); }, 10_000);
      setStatus(previous.stage, `${previous.text} 整页 PNG 已交给浏览器下载。`);
    } catch {
      setError(ui["export-error"], "浏览器无法导出完整的整页 PNG，未发起下载。请尝试使用较新的浏览器。");
      setStatus(previous.stage, previous.text);
    }
  });
});

window.addEventListener("pagehide", () => {
  operation?.abort();
  if (session) session.token = "";
  ui.token.value = "";
  clearDownload();
});

updateCount();
void loadOptions();
