"use strict";

const byId = (id) => document.getElementById(id);
const form = byId("generation-form");
const promptInput = byId("prompt");
const referenceField = byId("reference-field");
const upload = byId("image");
const chooseImage = byId("choose-image");
const imageFilename = byId("image-filename");
const clearImage = byId("clear-image");
const generateButton = byId("generate-button");
const generateLabel = byId("generate-label");
const errorBox = byId("generation-error");
const status = byId("generation-status");
const progress = byId("generation-progress");
const emptyGallery = byId("empty-gallery");
const gallery = byId("gallery");
const resultCount = byId("result-count");
const viewResults = byId("view-results");
const resultTemplate = byId("result-template");
const activeModel = byId("active-model");
const editsIntro = byId("edits-intro");
const pngDataUrl = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
const modelPattern = /^[!-~]{1,200}$/;

async function requestJSON(endpoint, {method = "GET", token, body} = {}) {
  const url = new URL(endpoint, window.location.href);
  const headers = {Accept: "application/json", "X-Fooocus-Request": "1"};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (method === "PUT") headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    method, headers, body,
    mode: "same-origin",
    credentials: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  const contentType = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  const payload = response.url === url.href && contentType === "application/json"
    ? await response.json().catch(() => null)
    : null;
  return {response, payload};
}

function hasShape(value, keys) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function appError(response, payload, fallback, secrets = []) {
  if (response.ok || !hasShape(payload, ["error"])
      || response.headers.get("X-Content-Type-Options") !== "nosniff"
      || !/\bno-store\b/i.test(response.headers.get("Cache-Control") || "")) return fallback;
  const message = payload.error;
  if (typeof message !== "string" || message.length > 512 || !/\p{Script=Han}/u.test(message)
      || /[\p{Cc}\p{Cf}]/u.test(message) || secrets.some((secret) => secret && message.includes(secret))) return fallback;
  return message;
}

function updateUpload() {
  const file = upload.files[0];
  imageFilename.textContent = file ? file.name : "未选择图片";
  clearImage.hidden = !file;
}

function applyEffectiveSettings({model, edits_enabled: editsEnabled}) {
  if (activeModel.textContent !== model) activeModel.textContent = model;
  if (!editsEnabled && !upload.disabled) {
    const hadReference = upload.files.length > 0;
    if (referenceField.contains(document.activeElement)) promptInput.focus();
    upload.value = "";
    updateUpload();
    if (hadReference) status.textContent = "参考图编辑已关闭，已移除所选参考图。";
  }
  referenceField.hidden = !editsEnabled;
  upload.disabled = !editsEnabled;
  chooseImage.disabled = !editsEnabled;
  editsIntro.hidden = !editsEnabled;
}

function showError(message = "") {
  errorBox.textContent = message;
  errorBox.hidden = !message;
}

function renderImages(images) {
  const cards = document.createDocumentFragment();
  const timestamp = Date.now();
  for (const [index, item] of images.entries()) {
    const number = index + 1;
    const card = resultTemplate.content.cloneNode(true);
    const preview = card.querySelector("img");
    const download = card.querySelector("a");
    preview.alt = `第 ${number} 张生成图像`;
    card.querySelector(".result-label").textContent = `图像 ${number}`;
    download.href = item.data_url;
    download.download = `fooocus-图像-${timestamp}-${number}.png`;
    download.setAttribute("aria-label", `将第 ${number} 张图像下载为 PNG`);
    download.addEventListener("click", () => {
      status.textContent = `已请求下载第 ${number} 张图像。`;
    });
    preview.src = item.data_url;
    cards.append(card);
  }
  gallery.replaceChildren(cards);
  emptyGallery.hidden = true;
  gallery.hidden = false;
  resultCount.textContent = `${images.length} 张图像`;
  resultCount.hidden = false;
  viewResults.hidden = false;
}

form.querySelectorAll("[data-prompt]").forEach((button) => {
  button.addEventListener("click", () => {
    promptInput.value = button.dataset.prompt;
    promptInput.focus();
  });
});

chooseImage.addEventListener("click", () => upload.click());
upload.addEventListener("change", updateUpload);
clearImage.addEventListener("click", () => {
  upload.value = "";
  updateUpload();
  chooseImage.focus();
});
viewResults.addEventListener("click", () => byId("results-title").focus());

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (generateButton.disabled) return;

  showError();
  status.textContent = "";
  const prompt = promptInput.value.trim();
  if (!prompt || prompt.length > promptInput.maxLength) {
    showError(prompt ? `提示词不得超过 ${promptInput.maxLength} 个字符。` : "请输入提示词后再生成图像。");
    promptInput.focus();
    return;
  }
  const file = upload.disabled ? null : upload.files[0];
  if (file && (!file.size || file.size > Number(upload.dataset.maxBytes))) {
    showError(file.size ? "参考图不得超过 10 MB。" : "参考图是空文件，请重新选择。");
    chooseImage.focus();
    return;
  }

  const data = new FormData(form);
  data.set("prompt", prompt);
  if (!file) data.delete("image");
  generateButton.disabled = true;
  generateLabel.textContent = "正在生成…";
  progress.hidden = false;
  gallery.setAttribute("aria-busy", "true");
  status.textContent = "正在生成图像，可能需要约一分钟。";

  try {
    const {response, payload} = await requestJSON(form.action, {method: "POST", body: data});
    status.textContent = "";
    if (!response.ok) {
      showError(appError(response, payload, "暂时无法生成图像，请重试。"));
      return;
    }
    if (!Array.isArray(payload?.images) || !payload.images.length || !payload.images.every((item) =>
      typeof item?.data_url === "string" && pngDataUrl.test(item.data_url)
    )) {
      showError("未收到可用的图像，请重试。");
      return;
    }
    renderImages(payload.images);
    status.textContent = `已生成 ${payload.images.length} 张图像，可下载。`;
  } catch {
    status.textContent = "";
    showError("无法连接到图像工作室，请检查网络后重试。");
  } finally {
    progress.hidden = true;
    gallery.setAttribute("aria-busy", "false");
    generateButton.disabled = false;
    generateLabel.textContent = "生成图像";
  }
});

const settingsPanel = byId("api-settings-panel");
const settingsEndpoint = settingsPanel.dataset.endpoint;
const unlockForm = byId("api-unlock-form");
const settingsForm = byId("api-settings-form");
const adminInput = byId("api-admin-token");
const unlockButton = byId("api-settings-unlock");
const lockButton = byId("api-settings-lock");
const settingsFields = byId("api-settings-fields");
const saveButton = byId("api-settings-save");
const modeInput = byId("api-mode");
const baseInput = byId("api-base-url");
const keyInput = byId("api-key");
const modelInput = byId("api-model");
const editsInput = byId("api-compatible-edits");
const settingsStatus = byId("api-settings-status");
const settingsSource = byId("api-settings-source");
const keyState = byId("api-key-state");

let adminToken = "";
let adminBusy = false;
let adminRequest = 0;
let publicRequest = 0;
let settingsChannel;
try {
  settingsChannel = new BroadcastChannel("fooocus-settings");
} catch {
  // Focus and visibility changes still refresh the effective settings.
}

function validEffective(settings) {
  return typeof settings?.model === "string" && modelPattern.test(settings.model)
    && typeof settings.edits_enabled === "boolean";
}

function baseURL(value) {
  if (typeof value !== "string" || !/^https?:\/\/[^/]/i.test(value) || /[\s?#\\]/.test(value)
      || /^https?:\/\/[^/]*@/i.test(value)) return null;
  try {
    const url = new URL(value);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

function validAdminSettings(settings) {
  return hasShape(settings, ["mode", "base_url", "model", "edits_enabled", "has_api_key", "source"])
    && validEffective(settings) && baseURL(settings.base_url) !== null
    && (settings.mode === "openai" || settings.mode === "compatible")
    && typeof settings.has_api_key === "boolean" && (settings.source === "env" || settings.source === "web");
}

async function refreshPublicSettings() {
  const request = ++publicRequest;
  try {
    const {response, payload} = await requestJSON(settingsEndpoint);
    if (request === publicRequest && response.ok && hasShape(payload, ["model", "edits_enabled"])
        && validEffective(payload)) applyEffectiveSettings(payload);
  } catch {
    // Leave the current effective settings intact when a background read fails.
  }
}

function setSettingsStatus(message = "", error = false) {
  settingsStatus.dataset.error = String(error);
  settingsStatus.textContent = message;
}

function updateAdminControls() {
  const unlocked = Boolean(adminToken);
  unlockForm.hidden = unlocked;
  settingsForm.hidden = !unlocked;
  adminInput.disabled = adminBusy;
  unlockButton.disabled = adminBusy;
  unlockButton.textContent = adminBusy ? "正在读取…" : "解锁并读取设置";
  settingsFields.disabled = !unlocked || adminBusy;
  saveButton.disabled = !unlocked || adminBusy;
  saveButton.textContent = adminBusy ? "正在保存…" : "保存设置";
}

function lockSettings() {
  adminRequest++;
  adminToken = "";
  adminBusy = false;
  unlockForm.reset();
  settingsForm.reset();
  adminInput.value = "";
  keyInput.value = "";
  settingsSource.textContent = "";
  keyState.textContent = "";
  updateAdminControls();
}

function showAdminSettings(settings) {
  modeInput.value = settings.mode;
  baseInput.value = settings.base_url;
  modelInput.value = settings.model;
  editsInput.checked = settings.edits_enabled;
  keyInput.value = "";
  const fromWeb = settings.source === "web";
  settingsSource.textContent = fromWeb ? "当前使用网页保存的设置。" : "当前使用环境变量或部署默认设置。";
  keyState.textContent = settings.has_api_key
    ? (fromWeb ? "网页已保存密钥。" : "环境中已配置密钥。")
    : "当前配置没有 API 密钥。";
  publicRequest++;
  applyEffectiveSettings(settings);
}

unlockForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (adminBusy || adminToken) return;
  const token = adminInput.value.trim();
  adminInput.value = "";
  if (!token) {
    setSettingsStatus("请输入管理员令牌。", true);
    adminInput.focus();
    return;
  }
  if (!/^[!-~]{1,256}$/.test(token)) {
    setSettingsStatus("管理员令牌最多 256 个字符，只能包含非空白的可见 ASCII 字符。", true);
    adminInput.focus();
    return;
  }
  const request = ++adminRequest;
  adminBusy = true;
  updateAdminControls();
  setSettingsStatus("正在验证管理员令牌并读取设置…");
  try {
    const {response, payload} = await requestJSON(settingsEndpoint, {token});
    if (request !== adminRequest) return;
    if (!response.ok) {
      setSettingsStatus(appError(response, payload, "无法解锁 API 设置，请检查令牌后重试。", [token]), true);
    } else if (!validAdminSettings(payload)) {
      setSettingsStatus("未收到可用的 API 设置，请重试。", true);
    } else {
      showAdminSettings(payload);
      adminToken = token;
      setSettingsStatus("已解锁 API 设置。");
    }
  } catch {
    if (request === adminRequest) setSettingsStatus("无法读取 API 设置，请检查网络后重试。", true);
  } finally {
    if (request === adminRequest) {
      adminBusy = false;
      updateAdminControls();
      if (settingsPanel.open && document.activeElement === document.body) {
        (adminToken ? modeInput : adminInput).focus();
      }
    }
  }
});

settingsForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (adminBusy || !adminToken) return;
  const token = adminToken;
  const key = keyInput.value.trim();
  keyInput.value = "";
  const base = baseInput.value.trim();
  const url = baseURL(base);
  const model = modelInput.value.trim();
  if (!url || url.protocol !== "https:" || url.port) {
    setSettingsStatus("请输入公网 HTTPS 基础地址（仅限 443 端口），不要包含登录凭据、查询参数或片段。", true);
    baseInput.focus();
    return;
  }
  if (!modelPattern.test(model)) {
    setSettingsStatus("请输入图像模型标识（最多 200 个字符，只能包含非空白的可见 ASCII 字符）。", true);
    modelInput.focus();
    return;
  }
  if (key && !/^[!-~]{1,4096}$/.test(key)) {
    setSettingsStatus("API 密钥最多 4096 个字符，只能包含非空白的可见 ASCII 字符。", true);
    keyInput.focus();
    return;
  }

  const request = ++adminRequest;
  adminBusy = true;
  updateAdminControls();
  setSettingsStatus("正在保存 API 设置…");
  const body = JSON.stringify({
    mode: modeInput.value,
    base_url: base,
    model,
    api_key: key,
    edits_enabled: editsInput.checked,
  });
  try {
    const {response, payload} = await requestJSON(settingsEndpoint, {method: "PUT", token, body});
    if (response.ok) settingsChannel?.postMessage("settings-changed");
    if (request !== adminRequest) return;
    if (response.status === 401 || response.status === 403) {
      lockSettings();
      setSettingsStatus(appError(response, payload, "管理员验证失败，请重新解锁 API 设置。", [token, key]), true);
      if (settingsPanel.open) adminInput.focus();
    } else if (!response.ok) {
      setSettingsStatus(appError(response, payload, "无法保存 API 设置，请重试。", [token, key]), true);
    } else if (!validAdminSettings(payload)) {
      setSettingsStatus("未能确认设置已保存，请重新解锁以读取当前设置。", true);
    } else {
      showAdminSettings(payload);
      setSettingsStatus("API 设置已保存并立即生效。");
    }
  } catch {
    if (request === adminRequest) setSettingsStatus("连接中断，无法确认是否已保存。请检查网络并重新解锁以读取当前设置。", true);
  } finally {
    if (request === adminRequest) {
      adminBusy = false;
      updateAdminControls();
      if (settingsPanel.open && document.activeElement === document.body) saveButton.focus();
    }
    void refreshPublicSettings();
  }
});

lockButton.addEventListener("click", () => {
  lockSettings();
  setSettingsStatus("API 设置已锁定。");
  adminInput.focus();
});
settingsPanel.addEventListener("toggle", () => {
  if (!settingsPanel.open) {
    adminInput.value = "";
    keyInput.value = "";
  }
});
settingsChannel?.addEventListener("message", ({data}) => {
  if (data === "settings-changed") void refreshPublicSettings();
});
window.addEventListener("focus", refreshPublicSettings);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void refreshPublicSettings();
});
window.addEventListener("pagehide", () => {
  lockSettings();
  setSettingsStatus();
});
window.addEventListener("pageshow", ({persisted}) => {
  if (persisted) void refreshPublicSettings();
});
lockSettings();
updateUpload();
chooseImage.disabled = upload.disabled;
generateButton.disabled = false;
void refreshPublicSettings();
