import { generationFailure, withRequestDetails } from "./api-errors.js";
import { presets, styles } from "./studio-catalog.js";
import { presetCopy, styleCopy } from "./studio-catalog-zh.js";
import { composeRequest, promptLimit } from "./studio-compose.js";

(() => {
  "use strict";

  const byId = (id) => document.getElementById(id);
  const settings = {
    panel: byId("api-settings-panel"),
    form: byId("api-unlock-form"),
    token: byId("api-admin-token"),
    unlock: byId("api-settings-unlock"),
    lock: byId("api-settings-lock"),
    actions: byId("api-settings-actions"),
    details: byId("api-settings-details"),
    mode: byId("api-mode"),
    model: byId("api-model"),
    keyState: byId("api-key-state"),
    status: byId("api-settings-status"),
    activeModel: byId("active-model"),
  };
  const generation = {
    form: byId("generation-form"),
    prompt: byId("prompt"),
    size: byId("size"),
    token: byId("generation-token"),
    submit: byId("generate-button"),
    label: byId("generate-label"),
    error: byId("generation-error"),
    status: byId("generation-status"),
    progress: byId("generation-progress"),
    empty: byId("empty-gallery"),
    gallery: byId("gallery"),
    count: byId("result-count"),
    link: byId("view-results"),
    title: byId("results-title"),
    template: byId("result-template"),
  };
  const composition = {
    controls: byId("composition-controls"),
    preset: byId("preset"),
    presetIntro: byId("preset-intro"),
    presetMapping: byId("preset-mapping"),
    clearPreset: byId("clear-preset"),
    styleSearch: byId("style-search"),
    styleMatches: byId("style-matches"),
    styleOptions: byId("style-options"),
    selectionCount: byId("style-selection-count"),
    selectionActions: byId("selected-style-actions"),
    selectedStyles: byId("selected-styles"),
    clearStyles: byId("clear-styles"),
    includeNegative: byId("include-negative"),
    requestPrompt: byId("request-prompt"),
    requestLength: byId("request-length"),
    requestSize: byId("request-size"),
  };
  const selectedStyles = new Set();
  const examples = generation.form.querySelectorAll(".example");
  const composeControls = [generation.prompt, generation.size, generation.token, generation.submit, composition.controls, ...examples];
  const tokenPattern = /^[A-Za-z0-9_-]{32,256}$/;
  const sizes = new Set(["", "auto", "1024x1024", "1536x1024", "1024x1536"]);
  const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
  const rasterLimit = 16 * 1024 * 1024;
  const maxImages = 4;
  const nonBase64 = /[^A-Za-z0-9+/]/g;
  const smallResponseLimit = 8 * 1024;
  // Each image is padded independently; reserve space for those boundaries and the JSON/data URL wrappers.
  const resultLimit = 4 * Math.ceil(rasterLimit / 3) + 4 * (maxImages - 1) + 4096;
  const invalidResponse = "接口没有返回有效的数据，请稍后再试。";
  const invalidImage = "未收到可用的 PNG、JPEG 或 WebP 图像。";
  const oversizedImage = "返回的图像超过工作室允许的大小。";

  let active = true;
  let publicRequest;
  let settingsRequest;
  let generationRequest;

  class DisplayError extends Error {}

  function request(path, options) {
    return fetch(path, {
      ...options,
      credentials: "omit",
      mode: "same-origin",
      cache: "no-store",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  }

  async function readResponse(response, limit, statusMessage, sizeMessage = invalidResponse) {
    if (!response.ok) {
      const details = await readJSON(response, smallResponseLimit).catch(() => null);
      throw new DisplayError(statusMessage(response, details?.code));
    }
    return readJSON(response, limit, sizeMessage);
  }

  async function readJSON(response, limit, sizeMessage = invalidResponse) {
    const type = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
    if (type !== "application/json" || !response.body) {
      void response.body?.cancel().catch(() => {});
      throw new DisplayError(invalidResponse);
    }
    if (Number(response.headers.get("Content-Length")) > limit) {
      void response.body.cancel().catch(() => {});
      throw new DisplayError(sizeMessage);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let size = 0;
    let json = "";
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          void reader.cancel().catch(() => {});
          throw new DisplayError(sizeMessage);
        }
        json += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
    try {
      return JSON.parse(json + decoder.decode());
    } catch {
      throw new DisplayError(invalidResponse);
    }
  }

  function modelLabel(model) {
    if (model === null) return "由上游决定";
    if (typeof model !== "string" || !model.length || model.length > 200 || /[^!-~]/.test(model)) {
      throw new DisplayError(invalidResponse);
    }
    return model;
  }

  async function loadPublicSettings() {
    const controller = new AbortController();
    publicRequest = controller;
    let response;
    try {
      response = await request("/api/settings", { headers: { Accept: "application/json" }, signal: controller.signal });
      const data = await readResponse(response, smallResponseLimit, () => invalidResponse);
      if (publicRequest === controller) settings.activeModel.textContent = modelLabel(data?.model);
    } catch {
      if (publicRequest === controller) settings.activeModel.textContent = withRequestDetails("暂无法读取", response);
    } finally {
      if (publicRequest === controller) publicRequest = undefined;
    }
  }

  function settingsStatus(message, error = false) {
    if (error) settings.status.dataset.error = "true";
    else delete settings.status.dataset.error;
    settings.status.textContent = message;
  }

  function setSettingsState(state) {
    settings.form.hidden = state === "unlocked";
    settings.details.hidden = state !== "unlocked";
    settings.token.disabled = settings.unlock.disabled = !active || state !== "locked";
    settings.unlock.textContent = state === "loading" ? "正在读取…" : "解锁并读取设置";
    settings.form.setAttribute("aria-busy", String(state === "loading"));
    settings.lock.disabled = !active;
    settings.actions.hidden = !active;
  }

  function lockSettings(message = "") {
    const controller = settingsRequest;
    settingsRequest = undefined;
    controller?.abort();
    settings.token.value = "";
    settings.mode.textContent = settings.model.textContent = settings.keyState.textContent = "";
    setSettingsState("locked");
    settingsStatus(message);
  }

  function settingsError({ status }, code) {
    if (code === "authorization_not_configured") return "未启用管理员访问，请联系管理员检查部署配置。";
    if (status === 401) return "管理员令牌无效，请重新输入。";
    if (status === 403) return "管理员访问不可用。请使用 HTTPS 从此页面访问，或联系部署管理员。";
    return "暂时无法读取设置，请稍后再试。";
  }

  settings.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!active || !settings.panel.open || settings.unlock.disabled || settingsRequest) return;

    let token = settings.token.value.trim();
    settings.token.value = "";
    if (!tokenPattern.test(token)) {
      settingsStatus("请输入有效的管理员令牌（32–256 位字母、数字、短横线或下划线）。", true);
      settings.token.focus();
      return;
    }

    const controller = new AbortController();
    settingsRequest = controller;
    const returnFocus = settings.form.contains(document.activeElement);
    setSettingsState("loading");
    settingsStatus("正在读取部署设置…");
    if (returnFocus) settings.lock.focus({ preventScroll: true });
    let response;
    try {
      const responsePromise = request("/api/settings", {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      token = "";
      response = await responsePromise;
      const data = await readResponse(response, smallResponseLimit, settingsError);
      if (settingsRequest !== controller) return;
      const model = modelLabel(data?.model);
      if (data.mode !== "compatible" || data.source !== "env" || typeof data.has_api_key !== "boolean") {
        throw new DisplayError(invalidResponse);
      }
      settings.mode.textContent = "OpenAI 兼容 · 部署环境";
      settings.model.textContent = model;
      settings.keyState.textContent = data.has_api_key ? "是" : "否";
      setSettingsState("unlocked");
      settingsStatus("已读取部署设置（只读）。查看完毕后可选择「锁定设置」。");
    } catch (error) {
      if (settingsRequest !== controller) return;
      setSettingsState("locked");
      const message = error instanceof DisplayError ? error.message : "无法读取设置接口，请检查网络后重试。";
      settingsStatus(withRequestDetails(message, response), true);
      if (returnFocus && settings.panel.open && document.activeElement === settings.lock) settings.token.focus();
    } finally {
      token = "";
      if (settingsRequest === controller) settingsRequest = undefined;
    }
  });

  // Native details only changes visibility; locking is the explicit discard action.
  settings.lock.addEventListener("click", () => {
    lockSettings("设置已锁定。");
    settings.token.focus();
  });

  function validateRaster(url, remaining) {
    if (typeof url !== "string") throw new DisplayError(invalidImage);
    const mime = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(url);
    if (!mime) throw new DisplayError(invalidImage);
    const [prefix, type] = mime;
    const encoded = url.length - prefix.length;
    if (encoded > 4 * Math.ceil(remaining / 3)) throw new DisplayError(oversizedImage);
    const padding = url.endsWith("==") ? 2 : url.endsWith("=") ? 1 : 0;
    const length = encoded - padding;
    if (length < 2 || length % 4 === 1 || (padding && encoded % 4)) throw new DisplayError(invalidImage);
    nonBase64.lastIndex = prefix.length;
    const invalid = nonBase64.exec(url);
    if (invalid && invalid.index < url.length - padding) throw new DisplayError(invalidImage);
    const byteLength = Math.floor(length * 3 / 4);
    if (byteLength > remaining) throw new DisplayError(oversizedImage);
    return { type, byteLength };
  }

  async function buildResults(images, signal) {
    if (!Array.isArray(images) || !images.length) throw new DisplayError("没有收到图像，请再试一次。");
    if (images.length > maxImages) throw new DisplayError(oversizedImage);
    let remaining = rasterLimit;
    const rasters = images.map((item) => {
      const url = item?.data_url;
      const { type, byteLength } = validateRaster(url, remaining);
      remaining -= byteLength;
      return { url, type };
    });
    const fragment = document.createDocumentFragment();
    for (const [index, { url, type }] of rasters.entries()) {
      if (signal.aborted) throw signal.reason;
      const card = document.importNode(generation.template.content, true);
      const image = card.querySelector("img");
      const download = card.querySelector(".download");
      const number = index + 1;
      image.alt = `生成的图像 ${number}`;
      image.src = url;
      const cancelDecode = () => image.removeAttribute("src");
      signal.addEventListener("abort", cancelDecode, { once: true });
      try {
        await image.decode();
      } catch {
        throw new DisplayError(invalidImage);
      } finally {
        signal.removeEventListener("abort", cancelDecode);
      }
      if (signal.aborted) throw signal.reason;
      // Worker checks raster headers before returning; reuse the browser's own decoded dimensions.
      const { naturalWidth: width, naturalHeight: height } = image;
      if (width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024) throw new DisplayError(oversizedImage);
      image.width = width;
      image.height = height;
      card.querySelector(".result-label").textContent = `图像 ${number}`;
      card.querySelector(".download-label").textContent = "下载图像";
      download.setAttribute("aria-label", `下载图像 ${number}`);
      download.download = `fooocus-${number}.${extensions[type]}`;
      download.href = url;
      fragment.append(card);
    }
    return fragment;
  }

  function generationError({ status }, code) {
    const summary = generationFailure(code);
    if (summary) return summary;
    switch (code) {
      case "invalid_prompt": return "请输入有效的提示词，长度不超过 4000 字符。";
      case "invalid_size": return "请选择工作室提供的图像尺寸。";
      case "request_too_large": return "生图请求过大，请缩短提示词后重试。";
      case "invalid_form":
      case "unsupported_media_type": return "请重新打开工作室，从当前页面提交表单。";
    }
    if (status === 401) return "生图访问令牌无效，请检查后重试。";
    if (status === 403) return "请使用 HTTPS 从当前工作室提交生图请求。";
    if ([400, 404, 413, 415, 422].includes(status)) return "生图请求未被接受，请检查提示词与选定的尺寸。";
    if (status === 429) return "生图请求过于频繁或额度不足，请稍后再试。";
    if (status === 503) return "生图服务未配置或暂不可用，请联系管理员。";
    if (status === 504) return "生图请求超时，请稍后手动重试。";
    return "生图接口请求失败，请稍后重试或联系管理员。";
  }

  function showGenerationError(message = "") {
    generation.error.hidden = !message;
    generation.error.textContent = message;
  }

  function setGenerating(busy) {
    for (const control of composeControls) control.disabled = !active || busy;
    generation.label.textContent = busy ? "正在生成…" : "生成图像";
    generation.progress.hidden = !busy;
    generation.empty.hidden = busy || !generation.gallery.hidden;
    generation.gallery.setAttribute("aria-busy", String(busy));
  }

  function composedRequest() {
    return composeRequest({
      prompt: generation.prompt.value,
      size: generation.size.value,
      preset: composition.preset.value,
      styles: selectedStyles,
      includeNegative: composition.includeNegative.checked,
    });
  }

  function showPresetSelection() {
    const preset = presets.find(({ name }) => name === composition.preset.value);
    const inheritedOption = generation.size.options[0];
    inheritedOption.textContent = preset ? `跟随预设 · ${preset.size}` : "模型默认尺寸";
    composition.clearPreset.disabled = !preset;
    composition.presetIntro.textContent = preset ? presetCopy[preset.name][1] : "";
    if (preset) {
      const styleNames = preset.default_styles.filter((name) => name !== "Fooocus V2");
      const originalSize = preset.default_aspect_ratio.replace("*", " × ");
      const approximate = preset.default_aspect_ratio.replace("*", "x") !== preset.size;
      composition.presetMapping.textContent = `原预设：${preset.name}。原始尺寸 ${originalSize} → ${preset.size}${approximate ? "（按方向近似）" : "（原尺寸）"}；静态风格：${styleNames.join("、") || "无"}。`;
    } else {
      composition.presetMapping.textContent = "";
    }
    showRequestPreview();
  }

  function showRequestPreview() {
    const { prompt, size } = composedRequest();
    const overLimit = prompt.length > promptLimit;
    if (composition.requestPrompt.value !== prompt) composition.requestPrompt.value = prompt;
    composition.requestPrompt.setAttribute("aria-invalid", String(overLimit));
    composition.requestLength.classList.toggle("over-limit", overLimit);
    composition.requestLength.textContent = `${prompt.length} / ${promptLimit} 字符${overLimit ? " · 已超出，缩短提示词或移除风格后可发送" : ""}`;
    composition.requestSize.textContent = size || "不发送（使用模型默认尺寸）";
  }

  for (const { name } of presets) composition.preset.add(new Option(`${presetCopy[name][0]} · ${name}`, name));
  const checkboxes = new Map();
  const searchable = (name) => name.normalize("NFKC").toLowerCase().replaceAll("-", " ");
  const styleRows = styles.map(({ name, prompt, upstreamName }, index) => {
    const [title, intro] = styleCopy[name];
    const row = document.createElement("label");
    row.className = "style-option";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = name;
    const label = document.createElement("span");
    label.className = "style-option-title";
    label.id = `style-option-title-${index}`;
    label.textContent = `${title} `;
    const original = document.createElement("span");
    original.className = "style-option-original";
    original.lang = "en";
    original.textContent = name;
    label.append(original);
    if (!prompt) {
      const negativeOnly = document.createElement("small");
      negativeOnly.className = "style-option-tag";
      negativeOnly.textContent = "仅负向";
      label.append(negativeOnly);
    }
    const description = document.createElement("span");
    description.className = "style-option-intro";
    description.id = `style-option-intro-${index}`;
    description.textContent = intro;
    checkbox.setAttribute("aria-labelledby", label.id);
    checkbox.setAttribute("aria-describedby", description.id);
    const copy = document.createElement("span");
    copy.className = "style-option-copy";
    copy.append(label, description);
    row.append(checkbox, copy);
    checkboxes.set(name, checkbox);
    return { row, keywords: searchable(`${name} ${upstreamName} ${title} ${intro}`) };
  });
  composition.styleOptions.replaceChildren(...styleRows.map(({ row }) => row));

  function filterStyles() {
    const words = searchable(composition.styleSearch.value).split(/\s+/).filter(Boolean);
    let count = 0;
    for (const { row, keywords } of styleRows) {
      row.hidden = !words.every((word) => keywords.includes(word));
      if (!row.hidden) count += 1;
    }
    composition.styleMatches.textContent = count ? `${count} / ${styles.length} 个静态风格` : "没有匹配的风格。";
    composition.styleOptions.scrollTop = 0;
  }

  function showSelectedStyles() {
    const chips = Array.from(selectedStyles, (name) => {
      const item = document.createElement("li");
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "example remove-style";
      remove.value = name;
      const [title] = styleCopy[name];
      remove.textContent = `${title} ×`;
      remove.setAttribute("aria-label", `移除 ${title}（${name}）`);
      item.append(remove);
      return item;
    });
    composition.selectedStyles.replaceChildren(...chips);
    composition.selectionActions.hidden = chips.length === 0;
    composition.clearStyles.disabled = chips.length === 0;
    composition.selectionCount.textContent = chips.length ? `另选 ${chips.length} 项` : "未另选";
    showRequestPreview();
  }

  composition.preset.addEventListener("change", showPresetSelection);
  composition.clearPreset.addEventListener("click", () => {
    composition.preset.value = "";
    showPresetSelection();
    composition.preset.focus();
  });
  composition.styleSearch.addEventListener("input", filterStyles);
  composition.styleOptions.addEventListener("change", ({ target }) => {
    if (target.checked) selectedStyles.add(target.value);
    else selectedStyles.delete(target.value);
    showSelectedStyles();
  });
  composition.selectedStyles.addEventListener("click", ({ target }) => {
    const button = target.closest(".remove-style");
    if (!button) return;
    const index = Array.from(selectedStyles).indexOf(button.value);
    checkboxes.get(button.value).checked = false;
    selectedStyles.delete(button.value);
    showSelectedStyles();
    const remaining = composition.selectedStyles.children;
    const next = remaining[Math.min(index, remaining.length - 1)]?.firstElementChild;
    (next ?? composition.selectionCount.parentElement).focus();
  });
  composition.clearStyles.addEventListener("click", () => {
    for (const name of selectedStyles) checkboxes.get(name).checked = false;
    selectedStyles.clear();
    showSelectedStyles();
    composition.selectionCount.parentElement.focus();
  });
  composition.includeNegative.addEventListener("change", showRequestPreview);
  generation.prompt.addEventListener("input", showRequestPreview);
  generation.size.addEventListener("change", showRequestPreview);
  filterStyles();
  showPresetSelection();
  showSelectedStyles();

  function clearResults() {
    generation.gallery.replaceChildren();
    generation.gallery.hidden = true;
    generation.count.hidden = true;
    generation.count.textContent = "";
    generation.link.hidden = true;
  }

  for (const example of examples) {
    example.addEventListener("click", () => {
      generation.prompt.value = example.dataset.prompt;
      showRequestPreview();
      generation.prompt.focus();
    });
  }

  generation.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!active || generationRequest) return;
    const { prompt, size } = composedRequest();
    let token = generation.token.value.trim();
    if (!prompt || generation.prompt.value.length > promptLimit) {
      showGenerationError(`请输入提示词，长度不超过 ${promptLimit} 字符。`);
      generation.prompt.focus();
      return;
    }
    if (prompt.length > promptLimit) {
      showGenerationError(`将发送的提示词超过 ${promptLimit} 字符。请缩短提示词、移除风格或关闭「避免事项」。`);
      composition.requestPrompt.focus();
      return;
    }
    if (!sizes.has(size)) {
      showGenerationError("请选择列表中的图像尺寸。");
      generation.size.focus();
      return;
    }
    if (!tokenPattern.test(token)) {
      showGenerationError("请输入有效的生图访问令牌（32–256 位字母、数字、短横线或下划线）。");
      generation.token.focus();
      return;
    }

    const controller = new AbortController();
    generationRequest = controller;
    const body = new URLSearchParams({ prompt });
    if (size) body.set("size", size);
    clearResults();
    showGenerationError();
    setGenerating(true);
    generation.status.textContent = "正在生成图像，请稍候。";

    let response;
    try {
      const responsePromise = request("/generate", {
        method: "POST",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "X-Fooocus-Request": "1" },
        body,
        signal: controller.signal,
      });
      token = "";
      response = await responsePromise;
      const data = await readResponse(response, resultLimit, generationError, oversizedImage);
      if (generationRequest !== controller) return;
      const results = await buildResults(data?.images, controller.signal);
      if (generationRequest !== controller) return;
      const count = `共 ${results.childElementCount} 张图像`;
      generation.gallery.replaceChildren(results);
      generation.gallery.hidden = false;
      generation.count.textContent = count;
      generation.count.hidden = generation.link.hidden = false;
      generation.status.textContent = `生成完成，${count}。可选择「查看生成结果」。`;
    } catch (error) {
      if (generationRequest !== controller) return;
      generation.status.textContent = "";
      const message = error instanceof DisplayError ? error.message : response
        ? "无法读取生图接口的响应，请手动重试。" : "无法连接生图接口，请检查网络后重试。";
      showGenerationError(withRequestDetails(message, response));
    } finally {
      token = "";
      if (generationRequest === controller) {
        generationRequest = undefined;
        setGenerating(false);
      }
    }
  });

  generation.link.addEventListener("click", () => generation.title.focus({ preventScroll: true }));

  window.addEventListener("pagehide", () => {
    active = false;
    const pending = [publicRequest, generationRequest];
    publicRequest = generationRequest = undefined;
    for (const controller of pending) controller?.abort();
    lockSettings();
    generation.token.value = "";
    generation.status.textContent = "";
    clearResults();
    showGenerationError();
    setGenerating(false);
  });

  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    active = true;
    lockSettings();
    generation.token.value = "";
    setGenerating(false);
    void loadPublicSettings();
  });

  lockSettings();
  setGenerating(false);
  void loadPublicSettings();
})();
