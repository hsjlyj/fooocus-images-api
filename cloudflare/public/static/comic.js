import { ComicError, drawComic, mediaType, readBlob, readRaster } from "./comic-render.js";
import { generationFailure, withRequestDetails } from "./api-errors.js";
import { beats, buildEditor, button, element, newLettering, scriptIssue } from "./comic-editor.js";

const byId = (id) => document.getElementById(`comic-${id}`);
const ui = Object.fromEntries([
  "form", "text", "text-hint", "count", "previous", "style", "style-description", "token", "submit", "capability",
  "plan-error", "active-style", "active-mode", "status", "reference", "reference-status", "reference-retry",
  "reference-image", "reference-cast", "reference-approve", "approval", "approve", "approval-status", "render", "action-error",
  "panels", "preview", "empty", "canvas", "preview-error", "layout-warnings", "transcript", "transcript-content", "export",
  "download", "download-hint", "export-error", "editor", "editor-content", "zoom-hint", "zoom", "zoom-title", "zoom-text",
  "zoom-canvas", "zoom-close", "zoom-prev", "zoom-next",
].map((id) => [id, byId(id)]));

const path = "/api/comic/";
const validToken = /^[A-Za-z0-9_-]{32,256}$/;
const proofPattern = /^[A-Za-z0-9_-]{43}$/;
const badResponse = "漫画接口没有返回可用的数据。";
const panelByteLimit = 16 * 1024 * 1024;
const referenceByteLimit = 8 * 1024 * 1024;
const abortedRequest = "请求因离开页面而中断，可手动重试。";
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

function messageFor(error, fallback, response) {
  const message = operation?.signal.aborted ? abortedRequest : error instanceof ComicError ? error.message : fallback;
  return withRequestDetails(message, response);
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

function comicFailure({ status }, code) {
  const summary = generationFailure(code);
  if (summary) return summary;
  switch (code) {
    case "invalid_novel": return "请检查小说片段的字数范围并移除控制字符。";
    case "invalid_previous": return "请检查前文的字数范围并移除控制字符。";
    case "too_many_characters": return "登场角色过多，请选择角色更少的小说片段。";
    case "invalid_comic_style": return "请选择页面提供的漫画画风。";
    case "sensitive_novel": return "小说、前文或分镜不能包含访问令牌或密钥，请先移除。";
    case "invalid_comic_plan": return "文本模型未返回有效分镜，请试用更短的片段，或联系管理员检查文本模型。";
    case "text_response_too_large": return "文本模型返回的数据过大，请试用更短的小说片段。";
    case "text_upstream_timeout": return "文本模型规划分镜超时，请稍后手动重试。";
    case "text_upstream_rate_limited": return "文本模型请求过多或额度不足，请稍后手动重试。";
    case "text_upstream_unavailable": return "文本模型暂不可用，请联系管理员检查文本接口、模型与密钥。";
    case "text_model_not_configured": return "漫画文本模型未正确配置，请联系管理员检查文本模型部署变量与密钥。";
    case "comic_image_not_configured": return "漫画生图模式或尺寸配置无效，请联系管理员检查部署设置。";
    case "invalid_comic_ticket": return "分镜凭证无效或部署设置已更改，请重新生成分镜。";
    case "comic_ticket_expired": return "分镜凭证已过期；已完成画面仍可查看，请重新生成分镜后再绘图。";
    case "comic_approval_required": return "请先确认分镜，再绘制参考图或分格。";
    case "invalid_comic_edit": return "无法确认编辑稿，请核对故事线、画面、造型版本、角色和文字。";
    case "invalid_comic_reference": return "参考图或证明与当前分镜不匹配，请预览并确认本页生成的同一张参考图。";
    case "comic_reference_required": return "此格需要本页已确认的角色参考图。";
    case "reference_not_required": return "这页漫画不需要角色参考图。";
    case "request_too_large": return "漫画请求或角色参考图超过大小限制。";
    case "invalid_comic_request":
    case "unsupported_media_type": return "漫画请求格式无效，请重新打开漫画页面后再试。";
  }
  if (status === 401) return "生图访问令牌无效，请重新输入。";
  if (status === 403) return "请使用 HTTPS 从当前漫画页面提交请求。";
  if (status === 429) return "请求过于频繁，请稍后手动重试。";
  if (status === 503) return "漫画服务未配置或暂不可用，请联系管理员。";
  if (status === 504) return "漫画请求超时，请稍后手动重试。";
  return "漫画接口请求失败，请稍后手动重试。";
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
    throw new ComicError(operation?.signal.aborted ? abortedRequest : "无法连接漫画接口，请检查网络后重试。");
  }
  if (!response.ok) {
    const data = await responseJSON(response, 8 * 1024).catch(() => null);
    const issue = data?.error?.code;
    const summary = operation?.signal.aborted ? abortedRequest : comicFailure(response, issue);
    throw new ComicError(withRequestDetails(summary, response));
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
  let response;
  try {
    response = await request("options");
    const data = await responseJSON(response);
    if (typeof data?.enabled !== "boolean" || ![null, "prompt", "reference"].includes(data.mode) ||
        (data.enabled && !data.mode) || !Array.isArray(data.styles) || data.styles[0]?.id !== "auto" ||
        !data.styles.every((style) => typeof style?.id === "string" && typeof style.name === "string" && typeof style.description === "string") ||
        !["minNovel", "maxNovel", "maxPrevious", "maxCharacters", "minPanels", "maxPanels"].every((key) => Number.isInteger(data.limits?.[key]))) {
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
  } catch (error) {
    ui.capability.dataset.enabled = "false";
    ui.capability.textContent = messageFor(error, "无法读取漫画功能配置。请检查网络或部署设置后刷新页面。", response);
  }
}

function commitPlan(data, selected, token, novel, previous) {
  const { plan, ticket, mode } = data ?? {};
  if (plan?.version !== 2 || plan.styleId !== selected || typeof plan.title !== "string" || typeof plan.visualStyle !== "string" ||
      !plan.context || typeof ticket !== "string" || !ticket || !["prompt", "reference"].includes(mode) ||
      !Array.isArray(plan.characters) || !Array.isArray(plan.panels) || plan.panels.length < 3 || plan.panels.length > 5 ||
      !plan.panels.every((panel, i) => panel?.id === i + 1 && Object.hasOwn(beats, panel.beat) &&
        Array.isArray(panel.text) && Array.isArray(panel.positions) && Array.isArray(panel.characters))) throw new ComicError(badResponse);
  if (session) session.renders.forEach(clearArt);
  const current = {
    plan, draftTicket: ticket, mode, token, novel, previous, renders: [],
    lettering: plan.panels.map(({ text }) => newLettering(text)), reference: { state: "pending" },
  };
  session = current;
  ui["editor-content"].replaceChildren();
  ui["editor"].hidden = ui.approval.hidden = ui["active-style"].hidden = ui["active-mode"].hidden = false;
  ui.panels.hidden = ui.transcript.hidden = ui.export.hidden = false;
  ui.transcript.open = false;
  ui["active-mode"].textContent = mode === "reference" ? `已启用参考图模式。${consistency}` :
    `本页只用文字提示绘图，不使用角色参考图。${consistency}`;
  setError(ui["export-error"]);
  buildEditor(ui["editor-content"], current, onEdit);
  onEdit();
}

function artInputs(plan) {
  const cast = new Map(plan.characters.map((role) => [role.id, role]));
  return plan.panels.map((panel) => JSON.stringify([
    plan.styleId, plan.visualStyle, plan.panels.length, panel.id, panel.layout, panel.scene, panel.positions,
    panel.characters.map((id) => cast.get(id)),
  ]));
}

function needsReference(panel) {
  return session.mode === "reference" && panel.characters.length > 0;
}

function clearArt(render) {
  render.bitmap?.close();
  render.bitmap = undefined;
  render.state = "pending";
  render.error = "";
}

function onEdit() {
  const { plan, renders, reference } = session;
  const inputs = artInputs(plan);
  const dirty = session.approvedTicket && (JSON.stringify(inputs) !== session.approvedInputs ||
    (session.mode === "reference" && JSON.stringify(plan.characters) !== session.approvedCast));
  const discardReference = dirty && (reference.blob || reference.active);
  if (dirty) {
    session.approvedTicket = "";
    session.invalidated = true;
    if (discardReference) session.reference = { state: "pending" };
  }
  for (const [i, input] of inputs.entries()) {
    let render = renders[i];
    if (!render) renders[i] = render = { state: "pending", input };
    else if (render.input !== input || discardReference && needsReference(plan.panels[i])) {
      clearArt(render);
      render.input = input;
    }
  }
  renders.splice(inputs.length).forEach(clearArt);
  session.scriptIssue = scriptIssue(plan);
  setError(ui["action-error"]);
  ui["active-style"].textContent = plan.styleId === "auto" ? `当前画风：自动 · ${plan.visualStyle}` :
    `当前画风：${styles.get(plan.styleId).name}`;
  buildPanelControls();
  buildTranscript();
  summarize();
  drawPreview();
}

function buildPanelControls() {
  const { plan, renders } = session;
  if (ui.panels.children.length !== plan.panels.length) {
    ui.panels.replaceChildren(...plan.panels.map((panel) => {
      const item = element("li", "", "panel-state");
      item.dataset.panelIndex = String(panel.id);
      const label = element("strong");
      const status = element("p", "", "panel-state-text");
      status.id = `comic-panel-${panel.id}-status`;
      const retry = button("", "retry-panel");
      retry.setAttribute("aria-describedby", status.id);
      const zoom = button("放大", "zoom-panel");
      zoom.setAttribute("aria-label", `放大第 ${panel.id} 格`);
      item.append(label, status, zoom, retry);
      return item;
    }));
  }
  for (const [i, panel] of plan.panels.entries()) {
    const item = ui.panels.children[i];
    const [label, status, zoom, retry] = item.children;
    setText(label, `第 ${panel.id} 格 · ${beats[panel.beat]}`);
    renders[i].controls = { item, status, zoom, retry };
  }
}

function textLines(panel) {
  const names = new Map(session.plan.characters.map(({ id, name }) => [id, name]));
  return panel.text.map((entry) => element("li", `${entry.kind === "caption" ? "旁白" : names.get(entry.speaker) ?? entry.speaker}：${entry.text}`));
}

function buildTranscript() {
  const { plan } = session;
  const list = element("ol");
  for (const panel of plan.panels) {
    const item = element("li");
    item.append(element("strong", `第 ${panel.id} 格 · ${beats[panel.beat]}`), element("p", `画面：${panel.scene}`));
    if (panel.text.length) {
      const lines = element("ul");
      lines.append(...textLines(panel));
      item.append(lines);
    } else item.append(element("p", `静默：${panel.silence || "尚未填写理由"}`));
    list.append(item);
  }
  ui["transcript-content"].replaceChildren(element("h3", plan.title), list);
}

function placeholder(panel) {
  if (panel.state === "rendering") return "正在绘制";
  if (panel.state === "error") return "绘制失败";
  if (!session.approvedTicket) return "分镜未确认";
  return needsReference(panel) && session.reference.state !== "ready" ? "等待确认参考图" : "等待绘制";
}

function canRender(panel) {
  return session.approvedTicket && !session.scriptIssue && (!needsReference(panel) || session.reference.state === "ready");
}

function pageIsDraft() {
  return !session.approvedTicket || Boolean(session.scriptIssue) || session.renders.some((item) => !item.bitmap) ||
    (session.plan.panels.some(needsReference) && session.reference.state !== "ready");
}

function sync() {
  disable(ui.submit, operation);
  ui.editor.disabled = Boolean(operation);
  if (!session) return;
  const { plan, reference, renders, scriptIssue: issue } = session;
  const approved = Boolean(session.approvedTicket);
  const castMode = plan.panels.some(needsReference);
  ui.approve.hidden = approved;
  disable(ui.approve, operation || issue);
  setText(ui["approval-status"], issue || (approved ? "分镜已确认。此步骤未发送生图请求。" : session.invalidated ?
    "绘图输入已修改，受影响插图和参考图凭证已失效；请重新确认。" : "核对校样后再确认分镜；确认前不会请求任何图片。"));
  ui.reference.hidden = !castMode;
  ui.reference.dataset.state = reference.state;
  const refText = {
    pending: approved ? "先绘制参考图，核对角色后手动确认。" : "确认分镜后才可绘制参考图。",
    rendering: "正在绘制参考图…",
    candidate: "请核对角色、造型与站位。确认只校验这张图，不会绘制分格；不合适可重画。",
    ready: "已确认。含角色的各格及单格重画均使用这张图的原始字节。",
    error: "未收到可用参考图。含角色的分格仍在等待；不会自动重试或降级。",
  };
  setText(ui["reference-status"], refText[reference.state] + (reference.error ? ` ${reference.error}` : ""));
  ui["reference-image"].hidden = !castMode || !reference.blob;
  ui["reference-approve"].hidden = reference.state !== "candidate";
  disable(ui["reference-approve"], operation || !approved || issue);
  setText(ui["reference-retry"], reference.state === "pending" ? "绘制参考图" : reference.state === "error" ? "重试参考图" : "重画参考图");
  disable(ui["reference-retry"], operation || !approved || issue);
  ui["reference-cast"].replaceChildren(...plan.characters.map((role, i) => element("li", `${Math.floor(i / 3) + 1} 行 ${i % 3 + 1} 列 · ${role.id} ${role.name} · ${role.lookVersion}`)));
  ui.render.hidden = !approved;
  disable(ui.render, operation || issue || (castMode && reference.state !== "ready") || !renders.some(({ state }) => state === "pending"));
  for (const [i, panel] of plan.panels.entries()) {
    const render = renders[i];
    const { item, status, retry, zoom } = render.controls;
    item.dataset.state = render.state;
    setText(status, render.state === "ready" ? "已完成" : render.state === "error" ?
      `绘制失败：${render.error}${render.bitmap ? " 已保留上一次的插图。" : ""}` :
      render.state === "rendering" && render.bitmap ? "正在重画，已保留当前插图。" : placeholder({ ...panel, state: render.state }));
    const action = render.state === "error" ? "重试" : "重画";
    setText(retry, action);
    retry.setAttribute("aria-label", `${action}第 ${panel.id} 格`);
    retry.hidden = !["ready", "error"].includes(render.state);
    disable(retry, operation || !canRender(panel));
    disable(zoom, session.previewError);
  }
  const count = renders.filter((item) => item.bitmap).length;
  const draft = pageIsDraft() || Boolean(session.layout?.warnings.length);
  ui.preview.dataset.state = session.previewError ? "error" : !draft ? "complete" : count ? "partial" : "planned";
  disable(ui.download, operation || session.previewError || issue);
  setText(ui["download-hint"], session.previewError || issue ? "请修正当前文字或排版后再导出。" :
    draft ? "导出带草稿标记的同一张整页校样。" : "导出与预览相同的整页成稿。");
}

function drawPreview() {
  const { plan, renders, lettering } = session;
  try {
    const names = new Map(plan.characters.map(({ id, name }) => [id, name]));
    const panels = plan.panels.map((panel, i) => ({ ...panel, bitmap: renders[i].bitmap, state: renders[i].state,
      lettering: lettering[i], text: panel.text.map((entry, j) => ({ ...entry, lettering: lettering[i].boxes[j] })) }));
    session.layout = drawComic(ui.canvas, plan, names, panels, placeholder, pageIsDraft());
    session.previewError = "";
    ui.canvas.hidden = ui["zoom-hint"].hidden = false;
  } catch (error) {
    ui.canvas.width = ui.canvas.height = 1;
    ui.canvas.hidden = ui["zoom-hint"].hidden = true;
    session.layout = null;
    session.previewError = messageFor(error, "无法绘制整页预览。仍可阅读分镜文字稿。");
  }
  ui.empty.hidden = true;
  setError(ui["preview-error"], session.previewError);
  const warnings = session.layout?.warnings ?? [];
  ui["layout-warnings"].replaceChildren(...warnings.map((text) => element("li", text)));
  ui["layout-warnings"].hidden = !warnings.length;
  if (ui.zoom.open) {
    if (session.layout?.frames[zoomIndex]) showZoom(zoomIndex);
    else ui.zoom.close();
  }
  sync();
}

function summarize() {
  const { renders, approvedTicket, reference, plan } = session;
  const count = renders.filter((item) => item.bitmap).length;
  if (!approvedTicket) setStatus("planned", "草稿校样：可核对原文、编辑分镜及查看排版；尚未确认绘图输入。");
  else if (plan.panels.some(needsReference) && reference.state !== "ready") setStatus("reference", "分镜已确认。绘制、预览并确认参考图后，可开始绘制分格。");
  else if (renders.some(({ state }) => state === "error")) setStatus(count ? "partial" : "error", `已有 ${count} / ${renders.length} 格插图。失败的单格请手动重试。`);
  else if (count === renders.length) setStatus("complete", `全部 ${count} 格已有插图，仍可调整文字或手动重画任一格。`);
  else setStatus("partial", `已有 ${count} / ${renders.length} 格插图；点击绘制按钮才会请求待画分格。`);
}

function referencePayload(ticket, blob, proof, index) {
  const form = new FormData();
  form.set("ticket", ticket);
  if (index !== undefined) form.set("index", String(index));
  form.set("reference", blob, `reference.${{ "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[blob.type]}`);
  form.set("proof", proof);
  return form;
}

async function paintReference(token) {
  const ref = session.reference;
  const oldState = ref.state;
  ref.state = "rendering";
  ref.error = "";
  sync();
  let response;
  let bitmap;
  try {
    response = await request("reference", { ticket: session.approvedTicket }, token);
    const candidate = response.headers.get("X-Comic-Reference-Candidate");
    if (!proofPattern.test(candidate ?? "")) {
      void response.body?.cancel().catch(() => {});
      throw new ComicError("参考图缺少校验信息，无法确认。");
    }
    const decoded = await readRaster(response, 864, referenceByteLimit);
    bitmap = decoded.bitmap;
    operation.signal.throwIfAborted();
    const canvas = ui["reference-image"];
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new ComicError("浏览器无法预览角色参考图。");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    ctx.drawImage(bitmap, 0, 0);
    Object.assign(ref, { state: "candidate", candidate, blob: decoded.blob });
    session.token = token;
  } catch (error) {
    ref.state = ref.blob ? oldState : "error";
    ref.error = messageFor(error, "未能生成参考图；请手动重试。", response) + (ref.blob ? " 已保留上一次的参考图。" : "");
  } finally {
    bitmap?.close();
  }
  summarize();
  drawPreview();
}

async function paintPanel(panel, token) {
  const render = session.renders[panel.id - 1];
  render.state = "rendering";
  setStatus("panel", `正在绘制第 ${panel.id} / ${session.renders.length} 格…`);
  drawPreview();
  let response;
  try {
    const { approvedTicket, reference } = session;
    const body = needsReference(panel) ? referencePayload(approvedTicket, reference.blob, reference.proof, panel.id) :
      { ticket: approvedTicket, index: panel.id };
    response = await request("panel", body, token);
    const { bitmap } = await readRaster(response, panel.layout === "wide" ? 832 : 470, panelByteLimit);
    if (operation.signal.aborted) {
      bitmap.close();
      throw new ComicError(abortedRequest);
    }
    render.bitmap?.close();
    Object.assign(render, { bitmap, state: "ready", error: "" });
    session.token = token;
  } catch (error) {
    render.state = "error";
    render.error = messageFor(error, "未能绘制此分镜，请手动重试。", response) +
      (needsReference(panel) ? " 若网关或模型不支持单图编辑，请联系管理员；不会自动降级。" : "");
  }
  drawPreview();
}

function takeToken() {
  const token = ui.token.value.trim() || session?.token;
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

function manual(control, action) {
  if (operation || control.hidden || control.getAttribute("aria-disabled") === "true") return;
  const token = takeToken();
  if (!token) return;
  setError(ui["plan-error"]);
  setError(ui["action-error"]);
  void run(async () => {
    try {
      await action(token);
    } catch (error) {
      setError(ui["action-error"], messageFor(error, "当前操作失败，请检查网络后手动重试。"));
    }
  });
}

ui.text.addEventListener("input", updateCount);
ui.style.addEventListener("change", updateStyleDescription);
ui.form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (!options?.enabled || operation) return;
  const novel = ui.text.value.trim();
  const previous = ui.previous.value.trim();
  const count = updateCount();
  const { minNovel, maxNovel, maxPrevious } = options.limits;
  if (count < minNovel || count > maxNovel) {
    setError(ui["plan-error"], `小说片段需要 ${minNovel}–${maxNovel} 字，当前 ${count} 字。`);
    ui.text.focus();
    return;
  }
  if ([...previous].length > maxPrevious) {
    setError(ui["plan-error"], `前文最多 ${maxPrevious} 字。`);
    ui.previous.focus();
    return;
  }
  const style = ui.style.value;
  if (!styles.has(style)) return;
  const token = takeToken();
  if (!token) return;
  setError(ui["plan-error"]);
  void run(async () => {
    setStatus("planning", session ? "正在规划新故事；当前校样暂时保留。" : "正在规划分镜、人物与对白…");
    let response;
    try {
      response = await request("plan", { novel, style, ...(previous && { previous }) }, token);
      const data = await responseJSON(response);
      operation.signal.throwIfAborted();
      commitPlan(data, style, token, novel, previous);
    } catch (error) {
      setError(ui["plan-error"], `分镜规划失败：${messageFor(error, "无法完成规划，请检查网络后重试。", response)}`);
      setStatus("error", session ? "新分镜未能规划，上一页校样及可用下载已保留。" : "未能规划分镜，尚未生成漫画。");
    }
  });
});

ui.approve.addEventListener("click", () => manual(ui.approve, async (token) => {
  const response = await request("approve", { ticket: session.draftTicket, plan: session.plan }, token);
  const data = await responseJSON(response);
  operation.signal.throwIfAborted();
  if (data?.plan?.version !== 2 || typeof data.ticket !== "string" || data.ticket === session.draftTicket) {
    throw new ComicError(withRequestDetails(badResponse, response));
  }
  session.approvedTicket = data.ticket;
  session.approvedInputs = JSON.stringify(artInputs(session.plan));
  session.approvedCast = JSON.stringify(session.plan.characters);
  session.invalidated = false;
  session.token = token;
  summarize();
  drawPreview();
  ui.status.focus({ preventScroll: true });
}));

ui["reference-retry"].addEventListener("click", () => manual(ui["reference-retry"], paintReference));
ui["reference-approve"].addEventListener("click", () => manual(ui["reference-approve"], async (token) => {
  const ref = session.reference;
  const response = await request("approve-reference", referencePayload(session.approvedTicket, ref.blob, ref.candidate), token);
  const data = await responseJSON(response);
  operation.signal.throwIfAborted();
  if (!proofPattern.test(data?.proof ?? "") || data.proof === ref.candidate) throw new ComicError(withRequestDetails(badResponse, response));
  if (ref.active && ref.active !== ref.candidate) {
    session.plan.panels.forEach((panel, i) => { if (needsReference(panel)) clearArt(session.renders[i]); });
  }
  Object.assign(ref, { state: "ready", proof: data.proof, active: ref.candidate, error: "" });
  session.token = token;
  summarize();
  drawPreview();
  ui.status.focus({ preventScroll: true });
}));

ui.render.addEventListener("click", () => manual(ui.render, async (token) => {
  for (const panel of session.plan.panels) {
    if (operation.signal.aborted) break;
    if (session.renders[panel.id - 1].state === "pending" && canRender(panel)) await paintPanel(panel, token);
  }
  summarize();
}));

let zoomIndex = 0;
function showZoom(index) {
  const frame = session?.layout?.frames[index];
  if (!frame) return;
  zoomIndex = index;
  const { id, x, y, width, height } = frame;
  const panel = session.plan.panels[index];
  const canvas = ui["zoom-canvas"];
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d").drawImage(ui.canvas, x, y, width, height, 0, 0, width, height);
  setText(ui["zoom-title"], `第 ${id} / ${session.plan.panels.length} 格 · ${beats[panel.beat]}`);
  ui["zoom-text"].replaceChildren(...textLines(panel));
  ui["zoom-text"].hidden = panel.text.length === 0;
  ui["zoom-prev"].disabled = index === 0;
  ui["zoom-next"].disabled = index === session.plan.panels.length - 1;
  if (!ui.zoom.open) ui.zoom.showModal();
}

ui.panels.addEventListener("click", (event) => {
  const control = event.target.closest("[data-action]");
  if (!control || !session) return;
  const index = Number(control.closest("[data-panel-index]").dataset.panelIndex) - 1;
  const panel = session.plan.panels[index];
  if (control.dataset.action === "zoom-panel") showZoom(index);
  else if (canRender(panel)) manual(control, async (token) => {
    await paintPanel(panel, token);
    summarize();
  });
});

ui.canvas.addEventListener("click", (event) => {
  const rect = ui.canvas.getBoundingClientRect();
  const x = (event.clientX - rect.left) * ui.canvas.width / rect.width;
  const y = (event.clientY - rect.top) * ui.canvas.height / rect.height;
  showZoom(session?.layout?.frames.findIndex((frame) => x >= frame.x && x < frame.x + frame.width && y >= frame.y && y < frame.y + frame.height));
});
ui["zoom-close"].addEventListener("click", () => ui.zoom.close());
ui["zoom-prev"].addEventListener("click", () => showZoom(zoomIndex - 1));
ui["zoom-next"].addEventListener("click", () => showZoom(zoomIndex + 1));
ui.zoom.addEventListener("close", () => { ui["zoom-canvas"].width = ui["zoom-canvas"].height = 1; });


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
      link.download = ui.preview.dataset.state === "complete" ? "comic-page.png" : "comic-draft.png";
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
