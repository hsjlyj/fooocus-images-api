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
  const examples = generation.form.querySelectorAll(".example");
  const composeControls = [generation.prompt, generation.size, generation.token, generation.submit, ...examples];
  const tokenPattern = /^[A-Za-z0-9_-]{32,256}$/;
  const sizes = new Set(["", "auto", "1024x1024", "1536x1024", "1024x1536"]);
  const extensions = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };
  const rasterLimit = 8 * 1024 * 1024;
  const settingsLimit = 8 * 1024;
  const resultLimit = 4 * Math.ceil(rasterLimit / 3) + 4096;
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
      void response.body?.cancel().catch(() => {});
      throw new DisplayError(statusMessage(response.status));
    }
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
    try {
      const response = await request("/api/settings", { headers: { Accept: "application/json" }, signal: controller.signal });
      const data = await readResponse(response, settingsLimit, () => invalidResponse);
      if (publicRequest === controller) settings.activeModel.textContent = modelLabel(data?.model);
    } catch {
      if (publicRequest === controller) settings.activeModel.textContent = "暂无法读取";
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

  function settingsError(status) {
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
    try {
      const responsePromise = request("/api/settings", {
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      token = "";
      const response = await responsePromise;
      const data = await readResponse(response, settingsLimit, settingsError);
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
      settingsStatus(error instanceof DisplayError ? error.message : "无法连接设置接口，请检查网络后重试。", true);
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
    if (length < 2 || length % 4 === 1 || (padding && encoded % 4) ||
        /[^A-Za-z0-9+/]/.test(url.slice(prefix.length, url.length - padding))) throw new DisplayError(invalidImage);
    const byteLength = Math.floor(length * 3 / 4);
    if (byteLength > remaining) throw new DisplayError(oversizedImage);
    return { type, byteLength };
  }

  async function buildResults(images, signal) {
    if (!Array.isArray(images) || !images.length) throw new DisplayError("没有收到图像，请再试一次。");
    if (images.length > 4) throw new DisplayError(oversizedImage);
    const fragment = document.createDocumentFragment();
    let remaining = rasterLimit;
    for (const [index, item] of images.entries()) {
      if (signal.aborted) throw signal.reason;
      const url = item?.data_url;
      const { type, byteLength } = validateRaster(url, remaining);
      remaining -= byteLength;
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

  function generationError(status) {
    if (status === 401) return "生图访问令牌无效，请检查后重试。";
    if (status === 403) return "请使用 HTTPS 从当前工作室提交生图请求。";
    if ([400, 404, 413, 415, 422].includes(status)) return "生图请求未被接受，请检查提示词或尝试模型默认尺寸。";
    if (status === 429) return "生图请求过于频繁或额度不足，请稍后再试。";
    if (status === 504) return "生图服务响应超时，请稍后再试。";
    if (status === 503) return "生图服务未配置或暂不可用，请联系管理员。";
    return "生图服务没有返回结果，请稍后再试或联系管理员。";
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
      generation.prompt.focus();
    });
  }

  generation.form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!active || generationRequest) return;
    const prompt = generation.prompt.value.trim();
    const size = generation.size.value;
    let token = generation.token.value.trim();
    if (!prompt || prompt.length > 4000) {
      showGenerationError("请输入提示词，长度不超过 4000 字符。");
      generation.prompt.focus();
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

    try {
      const responsePromise = request("/generate", {
        method: "POST",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "X-Fooocus-Request": "1" },
        body,
        signal: controller.signal,
      });
      token = "";
      const response = await responsePromise;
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
      showGenerationError(error instanceof DisplayError ? error.message : "无法连接生图接口，请检查网络后重试。");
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
