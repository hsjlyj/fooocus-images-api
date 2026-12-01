import { decodeRaster } from "./comic-render.js";
import { exportChapter, renderPage } from "./comic-work-page.js";
import { backupWork, createPage, emptyHandoff, openWorkStore, sourceText } from "./comic-work-store.js";
import { attemptResult, attempting, attemptText, mayRetry, workForm, workImage, workJSON, workOptions } from "./work-api.js";

const maxExcerpt = 1800;
const maxSource = 1_000_000;
const maxChapters = 1024;
const maxScenes = 4096;
const maxPages = 4096;
const validToken = /^[A-Za-z0-9_-]{32,256}$/;
const id = () => crypto.randomUUID();
const length = (text) => Array.from(text).length;
const normalize = (text) => text.replace(/\r\n?/g, "\n").normalize("NFC").trim();
const handoffFields = [
  ["time", "时间"], ["place", "地点"], ["characters", "人物目标与已知事实"],
  ["props", "关键道具"], ["threads", "未解线索"], ["looks", "外观与服装变化"],
];
const tabs = [["library", "书库"], ["outline", "章节大纲"], ["page", "漫画页"], ["roles", "角色"], ["references", "参考图"], ["backup", "备份与导出"]];
const offline = { enabled: false, mode: null, styles: [] };
const lastWorkKey = "comic-works.last-work.v1";
const lastTabKey = "comic-works.last-tab.v1";
const sourceCache = new WeakMap();

function fail(message) { throw new Error(message); }

function bounded(value, max, label, required = true, multiline = false) {
  const text = normalize(value);
  if (/[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(multiline ? text.replace(/[\n\t]/g, "") : text)) fail(`${label}含不支持的控制字符或换行。`);
  if (required && !text) fail(`请填写${label}。`);
  if (length(text) > max) fail(`${label}不能超过 ${max} 字。`);
  return text;
}

function sourceChars(work) {
  if (!sourceCache.has(work)) sourceCache.set(work, Array.from(work.segments.map((segment) => segment.text).join("")));
  return sourceCache.get(work);
}

function* lines(chars, start, end) {
  for (let at = start; at < end;) {
    const begin = at;
    while (at < end && chars[at] !== "\n" && chars[at] !== "\r") at++;
    const contentEnd = at;
    if (chars[at] === "\r" && at < end && chars[at + 1] === "\n" && at + 1 < end) at++;
    if (at < end) at++;
    yield { start: begin, end: at, text: chars.slice(begin, contentEnd).join("") };
  }
}

function heading(text) {
  const title = text.trim().replace(/^#{1,6}\s+/, "").trim();
  if (!title || length(title) > 120 || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(title)) return "";
  return /^(?:第\s*[〇零一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾０-９0-9]+\s*[章节回卷部篇](?:\s|[:：.、—-]|[\p{L}\p{N}]|$)|(?:序章|楔子|引子|尾声|终章|番外)(?:\s|[:：.、—-]|$)|(?:chapter|part)\s+(?:\d+|[ivxlcdm]+)(?:\s|[:：.、—-]|$)|(?:prologue|epilogue)(?:\s|[:：.、—-]|$))/iu.test(title) ? title : "";
}

function splitLocated(chars, at) {
  return Number.isInteger(at) && at >= 0 && at <= chars.length && !(chars[at - 1] === "\r" && chars[at] === "\n");
}

function containsText(chars, start, end) {
  for (let i = start; i < end; i++) if (/\S/u.test(chars[i])) return true;
  return false;
}

function checkRange(chars, start, end, label) {
  if (start >= end || !splitLocated(chars, start) || !splitLocated(chars, end)) fail(`${label}范围无效；不能从一个换行符中间切开。`);
  if (end - start > maxExcerpt) fail(`${label}的原文跨度不能超过 ${maxExcerpt} 字（包含空白与换行）。`);
  const text = normalize(chars.slice(start, end).join(""));
  if (!text) fail(`${label}至少需要一段非空原文。`);
  if (length(text) > maxExcerpt) fail(`${label}超过 ${maxExcerpt} 字，请缩短范围。`);
}

function createScene(start, end, title, pages = [createPage(start, end)]) {
  return { id: id(), title, start, end, summary: "", approved: null, attempt: null, pages };
}

function createChapter(start, title, scenes) {
  return { id: id(), title, start, scenes, handoff: { draft: emptyHandoff(), approved: null } };
}

// Natural paragraph ends are favored when practical, never by deleting or normalizing bytes of source text.
function sceneRanges(chars, start, end, preferParagraphs) {
  const paragraphEnds = [];
  if (preferParagraphs) {
    let body = false;
    let pending = false;
    let firstLine = true;
    for (const line of lines(chars, start, end)) {
      if (line.text.trim()) {
        if (pending) paragraphEnds.push(line.start);
        pending = false;
        if (!firstLine || !heading(line.text)) body = true;
        firstLine = false;
      } else if (body) pending = true;
    }
  }
  let first = start;
  while (first < end && !/\S/u.test(chars[first])) first++;
  let last = end - 1;
  while (last >= first && !/\S/u.test(chars[last])) last--;
  const ranges = [];
  let paragraph = 0;
  for (let at = start, textAt = first; at < end;) {
    while (paragraphEnds[paragraph] <= textAt) paragraph++;
    const rawLimit = Math.min(end, at + maxExcerpt);
    const preferred = paragraphEnds[paragraph];
    let split = preferred <= rawLimit ? preferred : rawLimit;
    if (textAt >= split) fail("原文中某段连续空白过长，不能在保留全部文字的同时建立非空场景；请检查 TXT 或分卷导入。");
    if (split === rawLimit && split < end) {
      if (split > last) split = last;
      // A nearby line end is friendlier than splitting a long paragraph in place.
      if (preferParagraphs) for (let p = split - 1; p > Math.max(textAt, at + Math.floor(maxExcerpt * 0.65)); p--) {
        if (chars[p] === "\n" || chars[p] === "\r") { split = p + 1; break; }
      }
    }
    if (!splitLocated(chars, split)) split--;
    while (split > textAt && length(normalize(chars.slice(textAt, split).join(""))) > maxExcerpt) {
      split = textAt + Math.floor((split - textAt) / 2);
      if (!splitLocated(chars, split)) split--;
    }
    if (split <= textAt) fail("未找到有效分段位置。原文未修改，请检查过长的空白或换行。");
    ranges.push([at, split]);
    at = split;
    textAt = split;
    while (textAt < end && !/\S/u.test(chars[textAt])) textAt++;
  }
  return ranges;
}

export function createWorkFromText(text, title, style, detectHeadings = true) {
  const chars = Array.from(text);
  if (!chars.length || chars.length > maxSource || !containsText(chars, 0, chars.length)) {
    fail(`TXT 必须含有非空正文，且不能超过 ${maxSource.toLocaleString("zh-CN")} 字。`);
  }
  const markers = [{ start: 0, title: "第 1 章" }];
  if (detectHeadings) {
    let seen = false;
    for (const line of lines(chars, 0, chars.length)) {
      const label = heading(line.text);
      if (!label) continue;
      if (!seen && !containsText(chars, 0, line.start)) markers[0].title = label;
      else {
        if (!seen) markers[0].title = "卷首";
        markers.push({ start: line.start, title: label });
      }
      seen = true;
      if (markers.length > maxChapters) fail("识别到太多标题。请关闭自动识别，再手动分章。");
    }
  }
  const layouts = (preferParagraphs) => markers.map(({ start }, index) => sceneRanges(chars, start, markers[index + 1]?.start ?? chars.length, preferParagraphs));
  let ranges;
  try { ranges = layouts(true); } catch { ranges = layouts(false); }
  if (ranges.reduce((count, group) => count + group.length, 0) > maxScenes) ranges = layouts(false);
  if (ranges.reduce((count, group) => count + group.length, 0) > maxScenes) fail("原文需要的场景过多，请分为多个作品导入。");
  const chapters = markers.map((marker, chapterIndex) => createChapter(marker.start, marker.title, ranges[chapterIndex].map(([start, end], index) => createScene(start, end, `场景 ${index + 1}`))));
  const segments = [];
  for (let i = 0; i < chars.length; i += maxExcerpt) segments.push({ id: id(), text: chars.slice(i, i + maxExcerpt).join("") });
  const work = {
    version: 1, id: id(), title: bounded(title, 120, "作品名"), style, segments, chapters, roles: [], references: [],
    selected: { chapter: chapters[0].id, page: chapters[0].scenes[0].pages[0].id },
  };
  sourceCache.set(work, chars);
  return work;
}

function activeChapter(work) { return work?.chapters.find((chapter) => chapter.id === work.selected.chapter) ?? work?.chapters[0]; }
function chapterPages(chapter) { return chapter.scenes.flatMap((scene) => scene.pages.map((page) => ({ scene, page }))); }
function counts(work) {
  let scenes = 0, pages = 0, planned = 0, approved = 0, art = 0, slots = 0;
  for (const chapter of work.chapters) for (const scene of chapter.scenes) {
    scenes++;
    for (const page of scene.pages) {
      pages++;
      if (page.plan) planned++;
      if (page.approved) approved++;
      art += page.slots.filter((slot) => slot.art).length;
      slots += page.slots.length;
    }
  }
  return { scenes, pages, planned, approved, art, slots };
}

function linkedAssets(work) {
  const ids = new Set();
  const link = (image) => { if (image) ids.add(image.asset); };
  for (const reference of work.references) { link(reference.candidate); link(reference.approved); }
  for (const chapter of work.chapters) for (const scene of chapter.scenes) for (const page of scene.pages) for (const slot of page.slots) {
    link(slot.art); link(slot.candidate);
  }
  return ids;
}

function priorContext(work, chapter) {
  const index = work.chapters.indexOf(chapter);
  if (index < 0) fail("当前章节不属于所打开的作品。");
  if (!index) return { text: "", stamp: "first" };
  const prior = work.chapters[index - 1];
  const confirmed = prior.handoff.approved;
  if (!confirmed) fail(`请先到「${prior.title}」核对并确认章末交接。不会使用交接草稿。`);
  const fields = handoffFields.map(([key, label]) => `${label}：${normalize(confirmed.data[key])}`);
  return { text: `上一章已确认交接（仅作背景）：\n${fields.join("\n")}`, stamp: confirmed.id };
}

export function approvedContext(work, chapter, scene) {
  const prior = priorContext(work, chapter);
  if (!chapter.scenes.includes(scene) || !scene.approved) fail("请先到「章节大纲」核对并确认本章场景摘要。");
  const text = [prior.text, `本场景已确认摘要（只绘制本页原文中的情节）：\n${normalize(scene.approved.summary)}`].filter(Boolean).join("\n\n");
  if (length(text) > maxExcerpt) fail("已确认的前情过长，请缩短摘要或交接并重新确认。");
  return { text, stamp: `${prior.stamp}:${scene.approved.id}` };
}

function loadedAttempts(work) {
  let changed = false;
  function mark(item) {
    if (item.attempt?.state !== "sending") return;
    item.attempt = { ...item.attempt, state: "unknown", message: "上次请求的结果未知。不会自动重试。" };
    changed = true;
  }
  for (const chapter of work.chapters) for (const scene of chapter.scenes) {
    mark(scene);
    for (const page of scene.pages) {
      mark(page);
      page.slots.forEach(mark);
    }
  }
  work.references.forEach(mark);
  return changed;
}

function element(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function group(className = "actions", ...children) {
  const node = element("div", "", className);
  node.append(...children);
  return node;
}

const hint = (text) => element("p", text, "hint");
function button(label, action, primary = false, disabled = false) {
  const node = element("button", label, primary ? "primary" : "secondary");
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", action);
  return node;
}

function field(label, input) {
  const node = element("label", "", "field");
  node.append(element("span", label), input);
  return node;
}

function input(type, value = "") {
  const node = element("input");
  node.type = type;
  node.value = value;
  return node;
}

function select(items, value) {
  const node = element("select");
  for (const [key, label] of items) {
    const option = element("option", label);
    option.value = key;
    node.append(option);
  }
  node.value = value;
  return node;
}

function area(text, rows = 3) {
  const node = element("textarea");
  node.rows = rows;
  node.value = text;
  return node;
}

function card(label, ...children) {
  const section = element("section", "", "card work-stack");
  section.append(element("h2", label), ...children);
  return section;
}

function readNumber(node) {
  const value = node.valueAsNumber;
  if (!Number.isInteger(value)) fail("请输入整数位置，或在下方原文中选择切分位置。");
  return value;
}

function cleanName(title) { return title.replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").slice(0, 80) || "漫画作品"; }

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const anchor = element("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

function pageUnused(page) {
  return !page.plan && !page.draft && !page.approved && !page.context && !page.attempt && !page.cast.length && !page.lettering.length && !page.slots.length;
}
function sceneUnused(scene) { return !scene.summary && !scene.approved && !scene.attempt && scene.pages.every(pageUnused); }
function handoffUnused(chapter) { return !chapter.handoff.approved && handoffFields.every(([key]) => !chapter.handoff.draft[key]); }

function dividePages(scene, at) {
  const left = [], right = [];
  for (const page of scene.pages) {
    if (page.end <= at) left.push(page);
    else if (page.start >= at) right.push(page);
    else {
      if (!pageUnused(page)) fail("该位置横跨已制作的页面，不能在这里拆分。");
      left.push({ ...page, end: at });
      right.push(createPage(at, page.end));
    }
  }
  if (!left.length) left.push(createPage(scene.start, at));
  if (!right.length) right.push(createPage(at, scene.end));
  return [left, right];
}

function divideScene(work, scene, at) {
  if (!sceneUnused(scene)) fail("场景已有摘要或制作记录，不能拆分；请保留现有成果。");
  const chars = sourceChars(work);
  checkRange(chars, scene.start, at, "前半段场景");
  checkRange(chars, at, scene.end, "后半段场景");
  const [left, right] = dividePages(scene, at);
  left.concat(right).forEach((page) => checkRange(chars, page.start, page.end, "拆分后的页面"));
  return [{ ...scene, end: at, pages: left }, createScene(at, scene.end, `${Array.from(scene.title).slice(0, 116).join("")}（续）`, right)];
}

function divideScenes(work, scenes, at) {
  const left = [], right = [];
  for (const scene of scenes) {
    if (scene.end <= at) left.push(scene);
    else if (scene.start >= at) right.push(scene);
    else {
      const [part1, part2] = divideScene(work, scene, at);
      left.push(part1);
      right.push(part2);
    }
  }
  if (!left.length || !right.length) fail("该位置必须在原文范围内部，且切分后两侧不能为空。");
  return [left, right];
}

function checkStructure(work, before, after, extraChapters = 0) {
  const total = counts(work);
  const pageCount = (scenes) => scenes.reduce((n, scene) => n + scene.pages.length, 0);
  if (work.chapters.length + extraChapters > maxChapters || total.scenes - before.length + after.length > maxScenes || total.pages - pageCount(before) + pageCount(after) > maxPages) {
    fail("章节、场景或页面已达到作品容量上限。");
  }
}

// Textareas use LF internally. The cursor is a UTF-16 offset; turn it back into a CP offset in untouched source.
function picker(work, start, end, label, initial) {
  const chars = sourceChars(work);
  const number = input("number", String(initial));
  number.min = String(start + 1);
  number.max = String(end - 1);
  number.step = "1";
  const view = area("", 6);
  view.readOnly = true;
  view.setAttribute("aria-label", "原文位置选择");
  const details = element("details");
  details.append(element("summary", `在原文定位（位置 ${start}–${end}）`));
  let offsets;
  details.addEventListener("toggle", () => {
    if (!details.open || offsets) return;
    const display = [];
    offsets = [start];
    for (let i = start; i < end; i++) {
      const char = chars[i];
      if (char === "\r" && i + 1 < end && chars[i + 1] === "\n") i++;
      display.push(char === "\r" ? "\n" : char);
      if (char.length === 2) offsets.push(i);
      offsets.push(i + 1);
    }
    view.value = display.join("");
  });
  details.append(view, button("使用光标位置", () => {
    if (offsets) number.value = String(offsets[view.selectionStart]);
  }));
  return { number, node: group("work-stack", field(label, number), details) };
}

function splitGuess(work, start, end) {
  const chars = sourceChars(work);
  const middle = start + Math.floor((end - start) / 2);
  let previous = 0;
  for (const line of lines(chars, start, end)) {
    if (line.start === start || !line.text.trim()) continue;
    if (line.start >= middle) return line.start;
    previous = line.start;
  }
  return previous || (splitLocated(chars, middle) ? middle : middle - 1);
}

function details(label, ...children) {
  const result = element("details", "", "work-stack");
  result.append(element("summary", label), ...children);
  return result;
}

function optionsStyles(options) {
  const entries = [["auto", "自动"]];
  for (const style of options.styles ?? []) {
    if (style?.id && style.id !== "auto") entries.push([style.id, style.label || style.name || style.id]);
  }
  return entries;
}

export function mountWorks(root) {
  let store, documentState, token = "", busy = false, tab = "library", selectedScene, selectedRole, selectedRef;
  let options = offline, optionsNote = "正在读取服务配置…", controller = new AbortController();
  let library = [], referenceMembers = [], drafts = [], disposePage, desiredTab;
  const status = element("p", "", "work-status");
  status.setAttribute("role", "status");
  const saveStatus = element("p", "", "hint");
  saveStatus.setAttribute("aria-live", "polite");
  const optionStatus = element("p", "", "hint");
  const lock = element("div", "", "work-stack");
  const nav = element("nav", "", "work-nav actions");
  nav.setAttribute("aria-label", "长篇漫画工作区");
  const body = element("div", "", "work-stack");
  const tokenField = input("password");
  tokenField.autocomplete = "off";
  tokenField.maxLength = 256;
  tokenField.autocapitalize = "off";
  tokenField.spellcheck = false;
  tokenField.setAttribute("aria-label", "本次会话的访问令牌");
  const tokenStatus = hint("未设置令牌。读取、编辑和备份不需要令牌。");
  const keepToken = () => {
    const value = tokenField.value.trim();
    tokenField.value = "";
    if (!validToken.test(value)) fail("请输入部署配置的有效访问令牌（32–256 个字符）。");
    token = value;
    tokenStatus.textContent = "令牌仅保留在当前页面内存，刷新后需重新输入。";
  };
  const credentials = details("设置访问令牌", tokenField, group("actions", button("在本次会话使用", () => {
    try { keepToken(); app.show("已设置本次会话令牌。"); } catch (error) { app.show(error.message, true); }
  }), button("忘记令牌", () => {
    token = "";
    tokenField.value = "";
    tokenStatus.textContent = "未设置令牌。读取、编辑和备份不需要令牌。";
    app.show("已清除会话令牌。");
  })), tokenStatus, optionStatus);
  tokenField.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    try { keepToken(); app.show("已设置本次会话令牌。"); } catch (error) { app.show(error.message, true); }
  });
  lock.append(credentials, nav, body);
  root.replaceChildren(status, saveStatus, lock);

  function readPreference(key) { try { return localStorage.getItem(key); } catch { return null; } }
  function preference(key, value) { try { localStorage.setItem(key, value); } catch { /* Optional convenience only. */ } }

  function displaySave() {
    const state = documentState;
    const pendingEdit = drafts.some((draft) => draft.dirty());
    let text = "";
    if (!store) text = "本地存储不可用 · 未保存。请尽快在「备份与导出」下载工程 ZIP；不要刷新或关闭页面。";
    else if (state?.failed) text = "本地保存失败 · 未保存。请下载工程 ZIP，再尝试保存或换到可用的浏览器存储环境。";
    else if (pendingEdit) text = "有未保存的编辑；保存草稿或切换操作时将写入本地。";
    else if (state && state.saved !== state.version) text = "正在保存到本机…";
    else if (state) text = "已保存到本机 · 建议定期下载工程 ZIP。";
    else text = "作品只保存在当前浏览器，建议定期备份。";
    if (saveStatus.textContent !== text) saveStatus.textContent = text;
    saveStatus.classList.toggle("error", !store || Boolean(state?.failed));
  }

  function commit({ put = [], remove = [] } = {}) {
    const state = documentState;
    if (!state) return Promise.reject(new Error("请先打开一个作品。"));
    const stamp = ++state.version;
    for (const key of remove) state.assets.set(key, { blob: null });
    for (const { id: key, blob } of put) state.assets.set(key, { blob });
    displaySave();
    const operation = state.tail.catch(() => {}).then(async () => {
      // The page editor can roll back failed image changes. Do not replay an
      // orphaned put (or a removal of restored art) in the next save.
      if (state.assets.size) {
        const linked = linkedAssets(state.work);
        for (const [key, entry] of state.assets) if (Boolean(entry.blob) !== linked.has(key)) state.assets.delete(key);
      }
      const pending = new Map(state.assets);
      try {
        if (!store) fail("本地存储不可用，当前修改未保存。请先备份；不会发送生成请求。");
        await store.save(state.work, {
          put: Array.from(pending).filter(([, entry]) => entry.blob).map(([id, entry]) => ({ id, blob: entry.blob })),
          remove: Array.from(pending).filter(([, entry]) => !entry.blob).map(([key]) => key),
        });
        for (const [key, entry] of pending) if (state.assets.get(key) === entry) state.assets.delete(key);
        state.saved = stamp;
        state.failed = false;
        const row = library.find((item) => item.id === state.work.id);
        if (row) row.title = state.work.title;
        else library.push({ id: state.work.id, title: state.work.title });
        preference(lastWorkKey, state.work.id);
      } catch (error) {
        state.failed = true;
        if (error.code === "work_conflict") fail("另一个窗口已更新此作品，未覆盖。请先备份此窗口的修改，再到书库重新打开作品。");
        throw error;
      } finally {
        if (documentState === state) displaySave();
      }
    });
    state.tail = operation;
    return operation;
  }

  async function localSave() {
    try { await commit(); return true; } catch (error) { app.show(error.message || "未能保存到本机，请先备份。", true); return false; }
  }

  async function asset(key) {
    const state = documentState;
    if (!state) fail("请先打开一个作品。");
    const staged = state.assets.get(key);
    if (staged?.blob) return staged.blob;
    if (!store) fail("本地存储不可用，无法读取这张图。");
    return store.asset(state.work.id, key);
  }

  function track(fields, apply) {
    const original = fields.map((node) => node.value);
    const draft = { dirty: () => fields.some((node, index) => node.value !== original[index]), collect: () => apply(fields.map((node) => node.value)), accept: () => fields.forEach((node, index) => { original[index] = node.value; }) };
    for (const node of fields) node.addEventListener("input", displaySave);
    drafts.push(draft);
  }

  async function flush() {
    const changed = drafts.filter((draft) => draft.dirty());
    const updates = changed.map((draft) => draft.collect());
    updates.forEach((update) => update());
    changed.forEach((draft) => draft.accept());
    if (changed.length) await localSave();
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    lock.inert = true;
    root.setAttribute("aria-busy", "true");
    app.show("");
    const before = documentState;
    const version = before?.version;
    const beforeTab = tab;
    let completed = false;
    try {
      await flush();
      await documentState?.tail.catch(() => {});
      await action();
      completed = true;
    } catch (error) {
      app.show(error?.message || "操作未完成，请稍后手动重试。", true);
    } finally {
      busy = false;
      lock.inert = false;
      root.removeAttribute("aria-busy");
      if (completed || before !== documentState || version !== documentState?.version || beforeTab !== tab) refresh();
      else displaySave();
    }
  }

  const app = {
    get work() { return documentState?.work; },
    get options() { return options; },
    get signal() { return controller.signal; },
    get busy() { return busy; },
    token() { if (!token && tokenField.value.trim()) keepToken(); if (!token) fail("请先在「设置访问令牌」输入本次会话的令牌。"); return token; },
    commit, asset, run, refresh,
    show(message, isError = false) {
      status.textContent = message;
      status.classList.toggle("error", isError);
    },
    context(chapter, scene) { return approvedContext(documentState?.work, chapter, scene); },
  };

  const action = (label, fn, primary = false, disabled = false) => button(label, () => void run(fn), primary, disabled);
  function setTab(next) {
    tab = next;
    if (next !== "library" && app.work) preference(lastTabKey, next);
  }

  function install(work, saved, next) {
    documentState = { work, version: 0, saved: saved ? 0 : -1, failed: !saved, tail: Promise.resolve(), assets: new Map() };
    selectedScene = selectedRole = selectedRef = undefined;
    referenceMembers = [];
    setTab(next);
  }

  async function maySwitch() {
    if (!documentState) return true;
    await documentState.tail.catch(() => {});
    return documentState.saved === documentState.version || window.confirm("现在离开将放弃未写入本机的修改。建议先下载工程 ZIP。确定继续吗？");
  }

  async function selectChapter(chapter, next = tab) {
    if (app.work.selected.chapter !== chapter.id) {
      app.work.selected = { chapter: chapter.id, page: chapterPages(chapter)[0]?.page.id ?? null };
      selectedScene = undefined;
      await localSave();
    }
    setTab(next);
  }

  async function selectPage(chapter, page, next = tab) {
    if (app.work.selected.page !== page.id || app.work.selected.chapter !== chapter.id) {
      app.work.selected = { chapter: chapter.id, page: page.id };
      await localSave();
    }
    setTab(next);
  }

  async function billed(target, perform, apply) {
    const before = target.attempt;
    if (!mayRetry(before)) return;
    target.attempt = attempting();
    try { await commit(); } catch (error) {
      target.attempt = before;
      throw error;
    }
    let assets;
    try { assets = await apply(await perform()); } catch (error) {
      target.attempt = attemptResult(error);
      try { await commit(); } catch (saveError) { fail(`${error.message || "请求出错。"} ${saveError.message || "请求状态未保存。"}`); }
      throw error;
    }
    target.attempt = attemptResult();
    try { await commit(assets); } catch (error) {
      target.attempt = { ...target.attempt, state: "unknown", message: "已发出请求，但结果未写入本机。请先备份或重试本地保存；不会自动重发。" };
      fail(`请求结果未保存；不会自动重发。${error?.message || "请先备份。"}`);
    }
    return true;
  }

  function ensureService(mode) {
    if (!options.enabled) fail("生成服务当前不可用。可以继续编辑和备份，不会发送请求。");
    if (mode && options.mode !== mode) fail("当前服务不支持此参考图操作，不会改用无参考图的请求。");
  }

  async function syncOptions(signal) {
    try {
      options = await workOptions(signal);
      optionsNote = options.enabled ? (options.mode === "reference" ? "服务已连接 · 支持角色参考图。" : "服务已连接 · 当前仅支持提示词生图，不会替代已要求的参考图。") : "服务未启用，可继续阅读、编辑和备份。";
    } catch {
      options = offline;
      optionsNote = "未能读取服务配置。可离线工作，需要生成时请手动刷新配置。";
    }
    optionStatus.textContent = optionsNote;
  }

  async function connectStore() {
    const opened = store ?? await openWorkStore();
    library = await opened.list();
    store = opened;
  }

  function renderLibrary() {
    const list = element("ul", "", "work-stack");
    for (const row of library) {
      const item = element("li");
      item.append(action(row.title, async () => {
        if (app.work?.id === row.id && !documentState.failed) { setTab("outline"); return; }
        if (!(await maySwitch())) return;
        if (!store) fail("本地书库不可用。请在存储可用时重试。");
        const work = await store.load(row.id);
        if (!work) fail("此作品已不存在，请刷新书库。");
        install(work, true, "outline");
        preference(lastWorkKey, work.id);
        if (loadedAttempts(work)) await localSave();
      }), documentState?.work.id === row.id ? "（当前作品）" : "");
      list.append(item);
    }
    const libraryPanel = card("作品书库", library.length ? list : hint("这里还没有已保存的作品。可以新建作品或恢复工程备份。"), group("actions", action("刷新本地书库", async () => {
      await connectStore();
      app.show("已刷新书库。");
    }), action("刷新生成服务配置", () => syncOptions(app.signal))));
    if (app.work && !library.some((row) => row.id === app.work.id)) libraryPanel.append(hint(`当前在内存中打开：${app.work.title}。请先备份再切换作品。`));

    const txt = input("file");
    txt.accept = ".txt,text/plain";
    const title = input("text");
    const style = select(optionsStyles(options), "auto");
    style.dataset.workImportStyle = "";
    const auto = input("checkbox");
    auto.checked = true;
    txt.addEventListener("change", () => {
      if (txt.files?.[0] && !title.value) title.value = Array.from(txt.files[0].name.replace(/\.txt$/i, "")).slice(0, 120).join("");
    });
    const importPanel = card("从 TXT 新建作品", hint("UTF-8 原文按字记录位置，不删改文本。识别常见中文章节与 Chapter 标题；无标题时可在大纲中手动切分。作品画风在导入时选定。"), field("选择 UTF-8 TXT（最多 4 MB）", txt), field("作品名", title), field("作品画风", style), field("自动识别章节标题", auto), action("导入为新作品", async () => {
      const file = txt.files?.[0];
      if (!file?.size || file.size > 4_000_000) fail("请选择不超过 4 MB 的非空 UTF-8 TXT。");
      if (!(await maySwitch())) return;
      let text;
      try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer()); }
      catch { fail("TXT 无法读取，或并非 UTF-8 编码。请另存为 UTF-8 后重试。"); }
      const work = createWorkFromText(text, title.value || file.name.replace(/\.txt$/i, ""), style.value, auto.checked);
      install(work, false, "outline");
      if (await localSave()) app.show(`已导入新作品，建立 ${work.chapters.length} 章。请先核对章节与场景。`);
    }, true));
    body.append(libraryPanel, importPanel, restorePanel());
  }

  function restorePanel() {
    const file = input("file");
    file.accept = ".zip,application/zip";
    return card("恢复工程 ZIP", hint("恢复会验证原文、制作数据和图片。默认不覆盖同 ID 作品；覆盖前请先备份旧版本。"), field("选择工程 ZIP", file), action("恢复工程", async () => {
      const archive = file.files?.[0];
      if (!archive) fail("请选择工程 ZIP。");
      if (!(await maySwitch())) return;
      if (!store) fail("本地存储不可用，不能恢复工程。请在存储可用的浏览器重试。");
      let work;
      try { work = await store.import(archive); }
      catch (error) {
        if (error.code !== "work_exists") throw error;
        if (!window.confirm("本机已有相同作品 ID；继续会替换该工程和图片。请确认已备份旧版本。确定覆盖？")) return;
        work = await store.import(archive, { replace: true });
      }
      install(work, true, "outline");
      if (loadedAttempts(work)) await localSave();
      library = await store.list();
      preference(lastWorkKey, work.id);
      if (!(documentState.failed)) app.show("工程已恢复到本地书库。不会自动继续任何请求。");
    }));
  }

  function activeScene(chapter) {
    return chapter.scenes.find((scene) => scene.id === selectedScene)
      ?? chapterPages(chapter).find(({ page }) => page.id === app.work.selected.page)?.scene ?? chapter.scenes[0];
  }

  async function repairSelection() {
    const work = app.work;
    const chapter = activeChapter(work);
    const pages = chapterPages(chapter);
    if (!pages.some(({ page }) => page.id === work.selected.page)) work.selected.page = pages[0]?.page.id ?? null;
    work.selected.chapter = chapter.id;
    await localSave();
  }

  function chapterStructure(work, chapter) {
    const index = work.chapters.indexOf(chapter);
    const next = work.chapters[index + 1];
    const end = next?.start ?? sourceChars(work).length;
    const title = input("text", chapter.title);
    track([title], ([value]) => {
      const name = bounded(value, 120, "章节名");
      return () => { chapter.title = name; };
    });
    const split = picker(work, chapter.start, end, "新章起点", chapter.scenes[1]?.start ?? splitGuess(work, chapter.start, end));
    const newTitle = input("text", `第 ${index + 2} 章（新章）`);
    const editor = details("编辑章节范围或手动分章", field("章节名", title), action("保存章节名", () => {}), hint("章节和场景按原文位置排序。分章不会修改原文；已有交接或制作记录的范围受保护。"), split.node, field("新章名称", newTitle), action("在此处拆出新章", async () => {
      if (!handoffUnused(chapter)) fail("本章已有交接内容，无法更改章节范围。");
      const at = readNumber(split.number);
      if (at <= chapter.start || at >= end) fail("新章起点必须位于本章内部。");
      const [left, right] = divideScenes(work, chapter.scenes, at);
      if (!right.every(sceneUnused)) fail("右侧场景已有制作记录，不能移入新章。");
      checkStructure(work, chapter.scenes, [...left, ...right], 1);
      const sibling = createChapter(at, bounded(newTitle.value, 120, "新章名称"), right);
      chapter.scenes = left;
      work.chapters.splice(index + 1, 0, sibling);
      await selectChapter(sibling, "outline");
    }, false, end - chapter.start < 2));

    if (next) {
      const nextEnd = work.chapters[index + 2]?.start ?? sourceChars(work).length;
      const boundary = picker(work, chapter.start, nextEnd, "下一章起点", next.start);
      editor.append(boundary.node, action("调整与下一章的分界", async () => {
        const at = readNumber(boundary.number);
        if (at === next.start) return;
        if (at <= chapter.start || at >= nextEnd) fail("分界必须位于这两章内部。");
        if (!handoffUnused(chapter) || !handoffUnused(next)) fail("相邻章节已有交接内容，不能移动分界。");
        const oldScenes = [...chapter.scenes, ...next.scenes];
        const [left, right] = divideScenes(work, oldScenes, at);
        for (const scene of at > next.start ? left.filter((item) => item.start >= next.start) : right.filter((item) => item.start < next.start)) {
          if (!sceneUnused(scene)) fail("不能跨章移动已有制作记录的场景。");
        }
        checkStructure(work, oldScenes, [...left, ...right]);
        chapter.scenes = left;
        next.scenes = right;
        next.start = at;
        await repairSelection();
      }));
    }
    return editor;
  }

  function sceneStructure(work, chapter, scene) {
    const index = chapter.scenes.indexOf(scene);
    const following = chapter.scenes[index + 1];
    const title = input("text", scene.title);
    track([title], ([value]) => {
      const name = bounded(value, 120, "场景名");
      return () => { scene.title = name; };
    });
    const split = picker(work, scene.start, scene.end, "新场景起点", splitGuess(work, scene.start, scene.end));
    const result = details("编辑场景或手动拆分", field("场景名", title), action("保存场景名", () => {}), split.node, action("在此处拆分场景", async () => {
      if (!handoffUnused(chapter)) fail("本章已有交接内容，请保留现有场景范围。");
      const parts = divideScene(work, scene, readNumber(split.number));
      checkStructure(work, [scene], parts);
      chapter.scenes.splice(index, 1, ...parts);
      selectedScene = parts[1].id;
      await repairSelection();
    }, false, scene.end - scene.start < 2));
    if (following) {
      const boundary = picker(work, scene.start, following.end, "下一场景起点", following.start);
      result.append(boundary.node, action("调整与下一场景的分界", async () => {
        const at = readNumber(boundary.number);
        if (at === following.start) return;
        if (!handoffUnused(chapter) || !sceneUnused(scene) || !sceneUnused(following)) fail("场景或章节已开始制作，不能移动该分界。");
        const chars = sourceChars(work);
        checkRange(chars, scene.start, at, "前一场景");
        checkRange(chars, at, following.end, "下一场景");
        const [left, right] = dividePages({ start: scene.start, end: following.end, pages: [...scene.pages, ...following.pages] }, at);
        left.concat(right).forEach((page) => checkRange(chars, page.start, page.end, "调整后的页面"));
        const adjusted = [{ ...scene, end: at, pages: left }, { ...following, start: at, pages: right }];
        checkStructure(work, [scene, following], adjusted);
        chapter.scenes.splice(index, 2, ...adjusted);
        await repairSelection();
      }));
    }
    return result;
  }

  function makePlanSummary(chapter, scene) {
    const work = app.work;
    return async () => {
      ensureService();
      const index = chapter.scenes.indexOf(scene);
      if (chapter.scenes.slice(0, index).some((earlier) => !earlier.summary)) fail("请按原文顺序先完成前面场景的摘要草稿。");
      const { text: previous } = priorContext(work, chapter);
      const novel = sourceText(work, scene.start, scene.end);
      if (!novel || length(novel) > maxExcerpt) fail("本场景原文为空或过长，请先检查场景范围。");
      if (scene.summary && !window.confirm("重新生成会替换场景草稿；已确认的版本保持不变。继续吗？")) return;
      const token = app.token();
      app.show("正在生成这段场景摘要，不会自动处理下一段…");
      const completed = await billed(scene, () => workJSON("outline", { novel, previous }, token, app.signal), (result) => {
        const summary = bounded(result?.summary ?? "", 350, "返回的场景摘要", true, true);
        const suggestions = handoffFields.map(([key, label]) => bounded(result?.handoff?.[key] ?? "", 150, label, false, true));
        scene.summary = summary;
        if (index === chapter.scenes.length - 1) handoffFields.forEach(([key], i) => {
          if (!chapter.handoff.draft[key]) chapter.handoff.draft[key] = suggestions[i];
        });
      });
      app.show(completed ? "已保存这段摘要草稿，请核对后再确认本章大纲。" : "未发送新请求。");
    };
  }

  function renderOutline(work, chapter) {
    const scene = activeScene(chapter);
    const idx = chapter.scenes.indexOf(scene);
    const selector = select(chapter.scenes.map((item, index) => [item.id, `${index + 1}. ${item.title} · ${item.approved?.summary === item.summary ? "已确认" : item.summary ? "有草稿" : "待摘要"}`]), scene.id);
    selector.dataset.workScene = "";
    selector.addEventListener("change", () => void run(() => { selectedScene = selector.value; }));
    const summary = area(scene.summary, 5);
    summary.dataset.workSummary = "";
    track([summary], ([value]) => {
      const draft = bounded(value, 350, "场景摘要", false, true);
      return () => { scene.summary = draft; };
    });
    const reviewed = chapter.scenes.filter((item) => item.approved?.summary === item.summary).length;
    const drafted = chapter.scenes.filter((item) => item.summary).length;
    const sceneDraft = action(scene.summary ? "重新生成本场景草稿" : "生成本场景草稿", makePlanSummary(chapter, scene), true);
    sceneDraft.dataset.workAction = "draft-scene";
    const reviewOutline = action("确认本章大纲", async () => {
      if (chapter.scenes.some((item) => !item.summary)) fail("请先为本章每个场景填写并核对摘要。");
      if (!window.confirm("确认这些摘要与原文一致，并将它们作为本章漫画页的已确认背景？")) return;
      for (const item of chapter.scenes) if (item.approved?.summary !== item.summary) item.approved = { id: id(), summary: item.summary };
      if (await localSave()) app.show("本章大纲已确认；已制作的页面仍保留，可在漫画页更新变化的前情。");
    }, true);
    reviewOutline.dataset.workAction = "approve-outline";
    const before = work.chapters[work.chapters.indexOf(chapter) - 1];
    let previous;
    if (!before) previous = hint("首章没有上一章交接。本章可从原文开始制作。");
    else if (before.handoff.approved) previous = details("核对实际使用的上一章已确认交接", element("pre", priorContext(work, chapter).text, "work-stack"));
    else previous = group("work-stack", hint(`上一章「${before.title}」的交接还未确认。可手写草稿，生成请求不会使用未确认交接。`), action("前往上一章确认交接", () => selectChapter(before, "outline")));

    const nextPending = chapter.scenes.find((item) => !item.summary);
    const raw = area(sourceChars(work).slice(scene.start, scene.end).join(""), 5);
    raw.readOnly = true;
    raw.setAttribute("aria-label", "本场景原文");
    const outline = card("章节大纲", hint(`已写摘要 ${drafted}/${chapter.scenes.length} · 已核对确认 ${reviewed}/${chapter.scenes.length} · ${chapterPages(chapter).length} 页`), previous,
      chapterStructure(work, chapter), field("场景", selector),
      group("actions", action("上一场景", () => { selectedScene = chapter.scenes[idx - 1].id; }, false, idx === 0), action("下一场景", () => { selectedScene = chapter.scenes[idx + 1].id; }, false, idx === chapter.scenes.length - 1), action("定位首个待写场景", () => { selectedScene = nextPending.id; }, false, !nextPending)),
      details(`核对本场景原文（${scene.start}–${scene.end}）`, raw), field("场景摘要草稿（最多 350 字）", summary));
    if (scene.attempt) outline.append(hint(attemptText(scene.attempt)));
    if (scene.approved && scene.approved.summary !== scene.summary) outline.append(details("目前仍生效的已确认摘要", element("p", scene.approved.summary)));
    const review = details("按顺序核对本章全部摘要");
    review.addEventListener("toggle", () => {
      if (!review.open) return;
      const list = element("ol", "", "work-stack");
      for (const item of chapter.scenes) {
        const entry = element("li");
        entry.append(element("strong", item.title), element("p", (item === scene ? summary.value.trim() : item.summary) || "待填写"));
        list.append(entry);
      }
      review.lastElementChild?.tagName === "OL" ? review.lastElementChild.replaceWith(list) : review.append(list);
    });
    outline.append(review);
    outline.append(group("actions", action("保存大纲草稿", () => {}), sceneDraft, reviewOutline,
      action(scene.pages.length ? "制作本场景漫画页" : "新增本场景首页", async () => {
        if (!scene.pages.length) {
          if (counts(work).pages >= maxPages) fail("页面已达到作品容量上限。");
          checkRange(sourceChars(work), scene.start, scene.end, "本场景首页");
          scene.pages.push(createPage(scene.start, scene.end));
        }
        await selectPage(chapter, scene.pages.find((page) => page.id === work.selected.page) ?? scene.pages[0], "page");
      })), sceneStructure(work, chapter, scene));
    body.append(outline, handoffPanel(chapter, work));
  }

  function handoffPanel(chapter, work) {
    const inputs = handoffFields.map(([key]) => {
      const node = area(chapter.handoff.draft[key], 2);
      node.dataset.workHandoff = key;
      return node;
    });
    track(inputs, (values) => {
      const data = Object.fromEntries(handoffFields.map(([key, label], i) => [key, bounded(values[i], 150, label, false, true)]));
      return () => { chapter.handoff.draft = data; };
    });
    const confirmed = chapter.handoff.approved;
    const current = confirmed && handoffFields.every(([key]) => confirmed.data[key] === chapter.handoff.draft[key]);
    const approve = action("确认章末交接", async () => {
      if (chapter.scenes.some((scene) => !scene.approved || scene.approved.summary !== scene.summary)) fail("请先核对并确认当前版章节大纲。");
      const data = Object.fromEntries(handoffFields.map(([key, label]) => [key, bounded(chapter.handoff.draft[key], 150, label, true, true)]));
      if (chapter.handoff.approved && handoffFields.every(([key]) => data[key] === chapter.handoff.approved.data[key])) {
        app.show("该版交接已确认，无需重复更新。");
        return;
      }
      if (!window.confirm("确认这些信息只描述本章结束时的状态，并允许紧接的下一章用作背景？")) return;
      chapter.handoff.approved = { id: id(), data };
      if (await localSave()) app.show("章末交接已确认。下一章只会收到这个已确认版本。");
    }, true);
    approve.dataset.workAction = "approve-handoff";
    const panel = card("章末交接", hint("只填写本章结束时已发生或明确的内容。每项最多 150 字；没有信息时写「无」或「原文未交代」。生成末场景草稿只会补充空栏，不会确认交接。"),
      hint(current ? "此版已确认。" : confirmed ? "草稿有更新；下一章仍使用先前确认的版本。" : "尚未确认；下一章生成流程不会使用草稿。"),
      ...handoffFields.map(([, label], index) => field(label, inputs[index])), group("actions", action("保存交接草稿", () => {}), approve));
    if (confirmed && !current) panel.append(details("查看目前生效的交接", ...handoffFields.map(([key, label]) => element("p", `${label}：${confirmed.data[key]}`))));
    const next = work.chapters[work.chapters.indexOf(chapter) + 1];
    if (next) panel.append(action(`前往下一章：${next.title}`, () => selectChapter(next, "outline")));
    return panel;
  }

  function pageStructure(work, chapter, scene, page) {
    const pages = scene.pages;
    const index = pages.indexOf(page);
    const start = input("number", String(page.start));
    const end = input("number", String(page.end));
    for (const node of [start, end]) { node.min = String(scene.start); node.max = String(scene.end); node.step = "1"; }
    const split = picker(work, page.start, page.end, "拆分位置", splitGuess(work, page.start, page.end));
    const unused = pageUnused(page);
    start.disabled = end.disabled = !unused;
    const reorder = async (step) => {
      [pages[index], pages[index + step]] = [pages[index + step], pages[index]];
      await localSave();
    };
    return details("本场景的页范围与顺序", hint(`可选范围 ${scene.start}–${scene.end}，起点含、终点不含。可为同一段原文安排多个叙事页。已有制作记录的页可调序，不能改绑原文。`),
      group("work-grid", field("本页起点", start), field("本页终点", end)),
      group("actions", action("保存本页范围", async () => {
        const a = readNumber(start), b = readNumber(end);
        if (a < scene.start || b > scene.end) fail("页面范围必须在当前场景内。");
        checkRange(sourceChars(work), a, b, "本页");
        page.start = a;
        page.end = b;
        await localSave();
      }, false, !unused), action("在场景中前移", () => reorder(-1), false, index <= 0), action("在场景中后移", () => reorder(1), false, index >= pages.length - 1),
      action("在此页后新增同范围空白页", async () => {
        if (counts(work).pages >= maxPages) fail("页面已达到作品容量上限。");
        const sibling = createPage(page.start, page.end);
        pages.splice(index + 1, 0, sibling);
        await selectPage(chapter, sibling, "page");
      })),
      split.node, action("在此处拆分未制作页", async () => {
        const at = readNumber(split.number);
        const chars = sourceChars(work);
        if (counts(work).pages >= maxPages) fail("页面已达到作品容量上限。");
        checkRange(chars, page.start, at, "前半页");
        checkRange(chars, at, page.end, "后半页");
        const sibling = createPage(at, page.end);
        page.end = at;
        pages.splice(index + 1, 0, sibling);
        await selectPage(chapter, sibling, "page");
      }, false, !unused || page.end - page.start < 2));
  }

  function renderWorkPage(work, chapter) {
    const all = chapterPages(chapter);
    const position = Math.max(0, all.findIndex(({ page }) => page.id === work.selected.page));
    if (!all.length) { body.append(card("漫画页", hint("本章尚无可排版的页面。"))); return; }
    const { scene, page } = all[position];
    const choice = select(all.map(({ scene, page }, index) => [page.id, `第 ${index + 1} 页 · ${scene.title}${page.approved ? " · 有确认版" : page.plan ? " · 有草稿" : ""}`]), page.id);
    choice.dataset.workPage = "";
    choice.addEventListener("change", () => void run(() => selectPage(chapter, all.find((entry) => entry.page.id === choice.value).page)));
    body.append(card("漫画页导航", field("本章页面", choice),
      group("actions", action("上一页", () => selectPage(chapter, all[position - 1].page), false, position === 0), action("下一页", () => selectPage(chapter, all[position + 1].page), false, position === all.length - 1),
        action("查看本场景大纲", () => { selectedScene = scene.id; setTab("outline"); }), action("查看跨页参考图", () => setTab("references"))), pageStructure(work, chapter, scene, page)));
    const region = element("div", "", "work-page");
    body.append(region);
    let context;
    try { context = app.context(chapter, scene); } catch (error) {
      region.append(hint(`${error.message} 仍可查看和编辑已保存的页。`));
    }
    if (context) region.append(details("查看当前可用于分镜的已确认前情", element("pre", context.text)));
    const editor = element("div", "", "work-stack");
    region.append(editor);
    try {
      const mounted = renderPage(editor, app, chapter, scene, page);
      if (typeof mounted === "function") disposePage = mounted;
      else if (mounted?.then) void mounted.then((cleanup) => {
        if (typeof cleanup === "function") { if (editor.isConnected) disposePage = cleanup; else cleanup(); }
      }).catch((error) => { if (editor.isConnected) app.show(error?.message || "无法显示漫画页。", true); });
    } catch (error) { app.show(error?.message || "无法显示漫画页。", true); }
  }

  function lookFields() {
    const label = input("text");
    const appearance = area("");
    return {
      nodes: [field("造型版本名（最多 32 字）", label), field("发型、体貌、服饰与辨识特征（最多 180 字）", appearance)],
      value: () => ({ id: id(), label: bounded(label.value, 32, "造型版本名"), appearance: bounded(appearance.value.replace(/\s+/gu, " "), 180, "外观"), retired: false }),
    };
  }

  function countLooks(work) { return work.roles.reduce((count, role) => count + role.looks.length, 0); }

  function renderRoles(work) {
    const name = input("text");
    const initial = lookFields();
    const add = card("新增角色", hint("角色和造型在作品内共用。创建后不覆盖旧造型；改变服饰、发型或年龄时请增加新版本。"), field("角色名（最多 20 字）", name), ...initial.nodes, action("添加角色及首个造型", async () => {
      if (work.roles.length >= 256 || countLooks(work) >= 4096) fail("角色或造型版本数量已达到上限。");
      const roleName = bounded(name.value, 20, "角色名");
      if (work.roles.some((role) => role.name === roleName)) fail("已有同名角色；可选择该角色并加入新造型。");
      const role = { id: id(), name: roleName, looks: [initial.value()] };
      work.roles.push(role);
      selectedRole = role.id;
      if (await localSave()) app.show("角色已加入作品。可在漫画页把分镜里的人物映射到该角色和版本。");
    }, true));
    if (!work.roles.length) { body.append(add); return; }
    const role = work.roles.find((item) => item.id === selectedRole) ?? work.roles[0];
    const choice = select(work.roles.map((item) => [item.id, item.name]), role.id);
    choice.addEventListener("change", () => void run(() => { selectedRole = choice.value; }));
    const usage = new Map(role.looks.map((look) => [look.id, 0]));
    for (const chapter of work.chapters) for (const { page } of chapterPages(chapter)) {
      for (const look of new Set([...page.cast, ...(page.approved?.cast ?? [])].filter((mapping) => mapping.role === role.id).map((mapping) => mapping.look))) {
        usage.set(look, (usage.get(look) ?? 0) + 1);
      }
    }
    const list = element("ul", "", "work-stack");
    for (const look of role.looks) {
      const linked = work.references.filter((ref) => ref.members.some((member) => member.role === role.id && member.look === look.id)).length;
      const item = element("li");
      item.append(element("strong", `${look.label}${look.retired ? "（已停用）" : ""}`), element("p", look.appearance), hint(`已映射到 ${usage.get(look.id)} 页 · 用于 ${linked} 个参考图组合`));
      if (!look.retired) item.append(action("停用此版本", async () => {
        if (!window.confirm("停用后不能用此版本发起新的绘制；原有映射和图片会保留。确定停用？")) return;
        look.retired = true;
        if (await localSave()) app.show("版本已停用，原有图片未改动。要继续制作，可在对应页选择新版本。");
      }));
      list.append(item);
    }
    const newer = lookFields();
    body.append(card("角色造型版本", field("选择角色", choice), list,
      details(`为「${role.name}」添加造型`, ...newer.nodes, action("添加新版本", async () => {
        if (role.looks.length >= 256 || work.roles.reduce((n, item) => n + item.looks.length, 0) >= 4096) fail("造型版本数已达到上限。");
        const look = newer.value();
        if (role.looks.some((item) => item.label === look.label)) fail("请使用不同的版本名，便于在漫画页识别。");
        role.looks.push(look);
        if (await localSave()) app.show("已添加造型，现有页面不会自动换装。");
      }, true))), add);
  }

  function renderPositions(members, withControls = false) {
    const positions = element("ol", "", "work-stack");
    for (let i = 0; i < members.length; i++) {
      const member = members[i];
      const item = element("li");
      item.append(element("strong", `第 ${Math.floor(i / 3) + 1} 行 · 第 ${i % 3 + 1} 位：${member.name} / ${member.label}`), hint(member.appearance));
      if (withControls) {
        const move = (step) => () => { [members[i], members[i + step]] = [members[i + step], members[i]]; };
        item.append(group("actions", action("前移", move(-1), false, i === 0), action("后移", move(1), false, i === members.length - 1), action("移出", () => { members.splice(i, 1); })));
      }
      positions.append(item);
    }
    return positions;
  }

  function memberSet(members) { return members.map((member) => `${member.role}/${member.look}`).sort().join(" "); }

  function referenceBuilder(work) {
    const choices = new Map();
    const used = new Set(referenceMembers.map((member) => member.role));
    for (const role of work.roles) if (!used.has(role.id)) for (const look of role.looks) if (!look.retired) {
      choices.set(`${role.id}/${look.id}`, { role: role.id, look: look.id, name: role.name, label: look.label, appearance: look.appearance });
    }
    const picker = select([["", "选择角色和造型"], ...Array.from(choices, ([key, { name, label }]) => [key, `${name} · ${label}`])], "");
    const add = button("加入此位置", () => void run(() => { if (choices.has(picker.value)) referenceMembers.push(choices.get(picker.value)); }), false, true);
    picker.addEventListener("change", () => { add.disabled = !choices.has(picker.value) || referenceMembers.length >= 6; });
    return card("建立单人或组合参考图", hint("按画面从左到右、从上到下排位，每行最多 3 位。组合中同一角色只能选一个造型，最多 6 位。"),
      renderPositions(referenceMembers, true), field("加入成员", picker), group("actions", add, action("保存此组合", async () => {
        if (!referenceMembers.length || referenceMembers.length > 6) fail("请选择 1–6 位不同角色。");
        if (referenceMembers.some((member) => isRetired(work, member))) fail("组合包含已停用版本，请移出后重选。");
        const set = memberSet(referenceMembers);
        const existing = work.references.find((ref) => memberSet(ref.members) === set);
        if (existing) { selectedRef = existing.id; app.show("已存在相同角色与版本组合，保留原有位置和图片。"); return; }
        if (work.references.length >= 4095) fail("作品参考图组合已达到上限。");
        const ref = { id: id(), members: referenceMembers.slice(), approved: null, candidate: null, attempt: null };
        work.references.push(ref);
        selectedRef = ref.id;
        referenceMembers = [];
        if (await localSave()) app.show("组合已保存。请单独生成并核对参考图。");
      }, true, !referenceMembers.length)));
  }

  function isRetired(work, member) {
    const version = work.roles.find((role) => role.id === member.role)?.looks.find((look) => look.id === member.look);
    return !version || version.retired;
  }

  function assetFigure(image, title, ready = () => {}) {
    const figure = element("figure", "", "work-proof preview");
    figure.append(element("figcaption", title));
    if (!image) { figure.append(hint("暂无图片。")); return figure; }
    const canvas = element("canvas");
    canvas.width = canvas.height = 1;
    canvas.hidden = true;
    canvas.setAttribute("role", "img");
    canvas.setAttribute("aria-label", `${title}，请按照上方行列顺序核对每位角色`);
    const note = hint("正在读取本地图片…");
    figure.append(canvas, note);
    void (async () => {
      let bitmap;
      try {
        bitmap = await decodeRaster(await asset(image.asset), 1000, 8 * 1024 * 1024);
        if (!figure.isConnected) return;
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext("2d");
        if (!ctx) fail("画布不可用。");
        ctx.drawImage(bitmap, 0, 0);
        canvas.hidden = false;
        note.hidden = true;
        ready();
      } catch {
        if (figure.isConnected) {
          note.classList.add("error");
          note.textContent = "无法读取这张本地图片。不会使用未核对的候选图或改用其他组合。";
        }
      } finally { bitmap?.close(); }
    })();
    return figure;
  }

  function renderReferences(work) {
    if (!work.references.length) body.append(card("跨页参考图", hint("先建立单人或多人组合，再生成候选图。只有明确确认的图能用于同一作品中恰好匹配角色及版本的画格。画风和参考图不能保证人物外观完全一致。")));
    else {
      const ref = work.references.find((item) => item.id === selectedRef) ?? work.references[0];
      const choose = select(work.references.map((item) => [item.id, `${item.members.map((member) => `${member.name}/${member.label}`).join("、")} · ${item.approved ? "已确认" : item.candidate ? "待核对" : "待生成"}`]), ref.id);
      choose.dataset.workReference = "";
      choose.addEventListener("change", () => void run(() => { selectedRef = choose.value; }));
      const retired = ref.members.some((member) => isRetired(work, member));
      const spec = { work: work.id, reference: ref.id, style: work.style, members: ref.members };
      const panel = card("跨页参考图", hint("只有完全相同的角色和造型集合才共用确认图；单人不是组合占位，缺图不会悄悄降级。生成的图可能画错站位或外观，请逐位核对。"), field("参考图组合", choose), renderPositions(ref.members));
      if (retired) panel.append(hint("此组合含已停用版本，旧图保留，但不能用于新绘制或重新生成。"));
      if (ref.attempt) panel.append(hint(attemptText(ref.attempt)));
      let seenCandidate = false;
      const approve = action("确认并启用候选图", async () => {
        ensureService("reference");
        if (!seenCandidate || !ref.candidate || retired) fail("请先检查候选图与位置，且不能使用已停用版本。");
        const candidate = ref.candidate;
        if (ref.approved && !window.confirm("启用候选图会替换本组合的已确认参考图；现有漫画画格不变。确定替换？")) return;
        const token = app.token();
        const blob = await asset(candidate.asset);
        await commit();
        const result = await workJSON("approve-reference", workForm({ spec, reference: blob, proof: candidate.proof }), token, app.signal);
        if (typeof result?.proof !== "string" || !result.proof) fail("服务没有返回可用的确认凭证。候选图保持不变。");
        const before = ref.approved;
        ref.approved = { asset: candidate.asset, proof: result.proof };
        ref.candidate = null;
        try { await commit({ remove: before && before.asset !== candidate.asset ? [before.asset] : [] }); }
        catch (error) {
          ref.approved = before;
          ref.candidate = candidate;
          throw error;
        }
        app.show("参考图已确认；可供匹配此组合的画格共用。现有画格不会重画。");
      }, true, true);
      approve.dataset.workAction = "approve-reference";
      panel.append(group("work-grid", assetFigure(ref.approved, "目前使用的已确认图"), assetFigure(ref.candidate, "待核对的候选图", () => {
        seenCandidate = true;
        approve.disabled = retired;
      })));
      const generate = action(ref.approved ? "生成新的参考候选图" : "生成参考候选图", async () => {
        ensureService("reference");
        if (retired) fail("请改用未停用的造型，重新建立参考组合。");
        if (ref.candidate) fail("请先确认或丢弃当前候选图，再生成新候选图。");
        const token = app.token();
        app.show("正在生成参考候选图，已确认图保持不变…");
        const completed = await billed(ref, () => workImage("reference", { spec }, token, app.signal, true), ({ blob, bitmap, proof }) => {
          try {
            if (!proof) fail("返回图片缺少候选凭证，保留已有图片。");
            const key = id();
            ref.candidate = { asset: key, proof };
            return { put: [{ id: key, blob }] };
          } finally { bitmap?.close(); }
        });
        app.show(completed ? "候选图已保存，请检查位置和外观再确认。" : "未发送新请求。");
      }, true, retired || Boolean(ref.candidate));
      generate.dataset.workAction = "generate-reference";
      const actions = group("actions", generate);
      if (ref.candidate) actions.append(approve, action("丢弃候选图", async () => {
        if (!window.confirm("确定丢弃这张候选图？已确认图会保留。")) return;
        const removed = ref.candidate;
        ref.candidate = null;
        try { await commit({ remove: removed.asset !== ref.approved?.asset ? [removed.asset] : [] }); }
        catch (error) { ref.candidate = removed; throw error; }
        app.show("候选图已丢弃，已确认图未改动。");
      }));
      panel.append(actions);
      body.append(panel);
    }
    if (work.roles.length) body.append(referenceBuilder(work));
    else body.append(card("添加组合前先建立角色", action("前往角色造型", () => setTab("roles"))));
  }

  function renderBackup(work, chapter) {
    const backup = action("下载工程 ZIP", async () => {
      const saved = store && documentState.saved === documentState.version;
      const blob = saved ? await store.backup(work) : await backupWork(work, asset);
      download(blob, `${cleanName(work.title)}-工程.zip`);
      app.show(saved ? "工程 ZIP 已交给浏览器下载。" : "当前工作稿的工程 ZIP 已交给浏览器下载；本地保存状态未改变。");
    }, true);
    backup.dataset.workAction = "backup";
    body.append(card("工程备份", hint("工程 ZIP 保留原文、章节、角色、参考图、分镜、原画与待选图。可在书库恢复；不包含访问令牌。"),
      group("actions", backup, action("重试本地保存", async () => {
        if (!store) await connectStore();
        if (await localSave()) app.show("已重新保存到本机。");
      })), action("去书库恢复工程", () => setTab("library"))));
    const archive = (extension) => async () => {
      app.show("正在逐页打包本章，不会发起生成请求…");
      const output = await exportChapter(app, chapter, extension);
      download(output.blob, `${cleanName(work.title)}-${cleanName(chapter.title)}${output.draft ? "-草稿" : ""}.${extension}`);
      app.show(`已交给浏览器下载本章 ${output.count} 页${output.draft ? "（含草稿标记）" : ""}。`);
    };
    body.append(card("按章导出漫画", hint(`当前章：${chapter.title}。导出按页面顺序打包 PNG；有分镜但未完成的页会标为草稿，尚无分镜的页会阻止导出。`),
      group("actions", action("导出本章 PNG ZIP", archive("zip"), true), action("导出本章 CBZ", archive("cbz")))));
  }

  function refresh() {
    disposePage?.();
    disposePage = undefined;
    drafts = [];
    nav.replaceChildren();
    body.replaceChildren();
    const work = app.work;
    for (const [key, label] of tabs) {
      if (!work && key !== "library") continue;
      const entry = action(label, () => setTab(key), tab === key);
      entry.dataset.workTab = key;
      if (tab === key) entry.setAttribute("aria-current", "page");
      nav.append(entry);
    }
    if (!work || tab === "library") renderLibrary();
    else {
      const chapter = activeChapter(work);
      const stats = counts(work);
      const label = optionsStyles(options).find(([key]) => key === work.style)?.[1] ?? work.style;
      const chooser = select(work.chapters.map((item, i) => [item.id, `${i + 1}. ${item.title} · ${chapterPages(item).length} 页`]), chapter.id);
      chooser.dataset.workChapter = "";
      chooser.addEventListener("change", () => void run(() => selectChapter(work.chapters.find((item) => item.id === chooser.value))));
      body.append(card(work.title, hint(`画风：${label} · ${work.chapters.length} 章 / ${stats.scenes} 场景 / ${stats.pages} 页 · 已有分镜 ${stats.planned} 页、确认 ${stats.approved} 页 · 已保留画格 ${stats.art}/${stats.slots}`), field("当前章节", chooser)));
      if (tab === "outline") renderOutline(work, chapter);
      else if (tab === "page") renderWorkPage(work, chapter);
      else if (tab === "roles") renderRoles(work);
      else if (tab === "references") renderReferences(work);
      else if (tab === "backup") renderBackup(work, chapter);
    }
    displaySave();
  }

  window.addEventListener("beforeunload", (event) => {
    if (!busy && !drafts.some((draft) => draft.dirty()) && (!documentState || documentState.saved === documentState.version)) return;
    event.preventDefault();
    event.returnValue = "";
  });
  window.addEventListener("pagehide", () => {
    controller.abort();
    token = "";
    tokenField.value = "";
    tokenStatus.textContent = "未设置令牌。读取、编辑和备份不需要令牌。";
  });
  window.addEventListener("pageshow", (event) => {
    if (!event.persisted) return;
    controller = new AbortController();
    if (tab === "page" && documentState) refresh();
  });

  optionStatus.textContent = optionsNote;
  root.setAttribute("aria-busy", "true");
  body.append(hint("正在打开本地书库…"));
  void (async () => {
    const settings = syncOptions(app.signal);
    try {
      await connectStore();
      const last = readPreference(lastWorkKey);
      if (last && library.some((item) => item.id === last)) {
        desiredTab = readPreference(lastTabKey);
        const work = await store.load(last);
        if (work) {
          install(work, true, tabs.some(([key]) => key !== "library" && key === desiredTab) ? desiredTab : "outline");
          if (loadedAttempts(work) && await localSave()) app.show("已恢复本地工作。结果未知的上次请求不会自动重试。");
        }
      }
    } catch (error) { app.show(error.message || "无法打开本地书库。可先在内存编辑，再下载工程备份。", true); }
    finally {
      root.removeAttribute("aria-busy");
      refresh();
    }
    // Local restoration must not wait for network configuration. If the import UI was
    // already opened, configure its native select in place rather than dropping a chosen file.
    await settings;
    const style = body.querySelector("[data-work-import-style]");
    if (style) {
      const updated = select(optionsStyles(options), style.value);
      style.replaceChildren(...updated.children);
      style.value = updated.value || "auto";
    } else if (!busy && tab === "page") refresh();
  })();
  return app;
}

const root = typeof document === "undefined" ? null : document.getElementById("comic-works-app");
if (root) mountWorks(root);
