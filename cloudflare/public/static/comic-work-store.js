import { decodeRaster } from "./comic-render.js";
import { makeZip, readZip, ZIP_MAX_BYTES, ZIP_MAX_ENTRIES } from "./comic-work-zip.js";

const MiB = 1024 * 1024;
const DB = "fooocus-comic-works";
const VERSION = 1;
const SOURCE_MAX = 1000000;
const EXCERPT_MAX = 1800;
const META_MAX = 8 * MiB;
const ASSET_MAX = ZIP_MAX_ENTRIES - 1;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const DIGEST = /^[A-Za-z0-9_-]{43}$/;
// A seal is detached (expiry + MAC); no encoded plans, render tickets or URL fields.
const SEAL = /^[1-9][0-9]{12}\.[A-Za-z0-9_-]{43}$/;
const CAST_ID = /^C[1-6]$/;
const STAMP = /^[A-Za-z0-9:._|-]{1,256}$/;
const INVALID_LINE = /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u;
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u;
const STORY_TEXT = /[\p{L}\p{N}]/u;
const STYLES = new Set(["auto", "manga-tone", "color-scroll", "clear-line", "retro-print", "noir", "ink-wash", "woodcut"]);
const MIME_EXT = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"]]);
const EXT_MIME = new Map([...MIME_EXT].map(([mime, ext]) => [ext, mime]));
const HANDOFF = ["time", "place", "characters", "props", "threads", "looks"];
const CONTEXT = ["prior", "who", "when", "where", "goal", "cause", "turn", "landing"];
const MANIFEST = "work.json";
const ASSET_PATH_LENGTH = "assets/".length + 36 + ".webp".length;

class WorkStoreError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function requireWork(pass, field) {
  if (!pass) throw new WorkStoreError("invalid_work", `作品数据无效：${field}。`);
}

function record(value) {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function fields(value, keys, field) {
  requireWork(record(value) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => {
      const property = Object.getOwnPropertyDescriptor(value, key);
      return property?.enumerable && Object.hasOwn(property, "value");
    }), field);
}

function list(value, min, max, field) {
  requireWork(Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype && value.length >= min &&
    value.length <= max && Reflect.ownKeys(value).length === value.length + 1, field);
  for (let i = 0; i < value.length; i++) {
    const entry = Object.getOwnPropertyDescriptor(value, i);
    requireWork(entry?.enumerable && Object.hasOwn(entry, "value"), field);
  }
  return value;
}

function validId(value, field) {
  requireWork(typeof value === "string" && UUID.test(value), field);
}

function pattern(value, rule, field) {
  requireWork(typeof value === "string" && rule.test(value), field);
}

function textLength(value) {
  let length = 0;
  for (const _ of value) length++;
  return length;
}

function text(value, max, field, { min = 0, mode = "line" } = {}) {
  requireWork(typeof value === "string" && value.length >= min && value.length <= 2 * max &&
    !UNPAIRED_SURROGATE.test(value), field);
  if (mode === "line" || mode === "canonical") requireWork(!INVALID_LINE.test(value), field);
  if (mode === "multiline") requireWork(!INVALID_LINE.test(value.replace(/[\r\n\t]/g, "")), field);
  if (mode === "canonical") requireWork(value === value.trim().normalize("NFC"), field);
  const length = textLength(value);
  requireWork(length >= min && length <= max, field);
  return length;
}

function integer(value, min, max, field) {
  requireWork(Number.isSafeInteger(value) && value >= min && value <= max, field);
}

function attempt(value) {
  if (value === null) return;
  fields(value, ["state", "at", "message"], "请求记录");
  requireWork(["sending", "unknown", "failed", "done"].includes(value.state), "请求状态");
  integer(value.at, 0, 8640000000000000, "请求时间");
  text(value.message, 1024, "请求说明", { mode: "multiline" });
}

function restoreAttempts(work) {
  const restore = value => {
    if (value?.state === "sending") value.state = "unknown";
  };
  for (const reference of work.references) restore(reference.attempt);
  for (const chapter of work.chapters) for (const scene of chapter.scenes) {
    restore(scene.attempt);
    for (const page of scene.pages) {
      restore(page.attempt);
      for (const slot of page.slots) restore(slot.attempt);
    }
  }
  return work;
}

export function emptyHandoff() {
  return Object.fromEntries(HANDOFF.map(key => [key, ""]));
}

export function createPage(start, end) {
  return { id: crypto.randomUUID(), start, end, plan: null, lettering: [], slots: [], cast: [],
    draft: null, approved: null, context: null, attempt: null };
}

export function sourceText(work, from, to) {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to <= from) return "";
  let offset = 0;
  let result = "";
  for (const { text: content } of work.segments) {
    const points = Array.from(content);
    if (from < offset + points.length && to > offset) {
      result += points.slice(Math.max(0, from - offset), to - offset).join("");
    }
    offset += points.length;
    if (offset >= to) break;
  }
  return result.replace(/\r\n?/g, "\n").normalize("NFC").trim();
}

function validatePlan(plan, style, strict = false) {
  fields(plan, ["version", "title", "visualStyle", "styleId", "context", "characters", "panels"], "分镜");
  requireWork(plan.version === 2 && plan.styleId === style, "分镜版本或画风");
  const line = (value, max, field, optional = false) => text(value, max, field,
    strict ? { min: optional ? 0 : 1, mode: "canonical" } : { mode: "multiline" });
  line(plan.title, 36, "分镜标题");
  if (style === "auto") line(plan.visualStyle, 220, "自动画风");
  else requireWork(plan.visualStyle === "", "预设画风");
  fields(plan.context, CONTEXT, "分镜故事线");
  for (const key of CONTEXT) line(plan.context[key], 110, "分镜故事线文字", key === "prior");
  const cast = new Map();
  const names = new Set();
  let last = "";
  for (const member of list(plan.characters, 0, 6, "分镜角色")) {
    fields(member, ["id", "name", "appearance", "lookVersion"], "分镜角色");
    pattern(member.id, CAST_ID, "分镜角色编号");
    requireWork(member.id > last, "分镜角色顺序");
    last = member.id;
    line(member.name, 20, "分镜角色名称");
    line(member.appearance, 180, "分镜角色外观");
    line(member.lookVersion, 32, "分镜造型版本");
    if (strict) requireWork(!names.has(member.name), "已确认分镜重名角色");
    names.add(member.name);
    cast.set(member.id, member);
  }
  const panels = list(plan.panels, 3, 5, "分镜格数");
  const used = new Set();
  let silentCount = 0;
  for (const [i, panel] of panels.entries()) {
    fields(panel, ["id", "layout", "beat", "characters", "positions", "scene", "silence", "text"], "分镜格");
    const layout = panels.length >= 4 && (i === 1 || i === 2) ? "regular" : "wide";
    const beat = !i ? "opening" : i === panels.length - 1 ? "landing" : i === panels.length - 2 ? "turn" : "progress";
    requireWork(panel.id === i + 1 && panel.layout === layout && panel.beat === beat, "分镜格序或版式");
    list(panel.characters, 0, 6, "在场角色");
    list(panel.positions, panel.characters.length, panel.characters.length, "角色构图");
    const present = new Set();
    for (const [j, id] of panel.characters.entries()) {
      requireWork(cast.has(id) && !present.has(id), "在场角色编号");
      present.add(id);
      used.add(id);
      const point = panel.positions[j];
      fields(point, ["id", "x", "y"], "角色坐标");
      requireWork(point.id === id, "角色坐标编号");
      integer(point.x, 5, 95, "角色横坐标");
      integer(point.y, 5, 95, "角色纵坐标");
    }
    line(panel.scene, 240, "格内场景");
    list(panel.text, 0, 3, "文字条数");
    line(panel.silence, 80, "静默理由", Boolean(panel.text.length));
    let length = 0;
    for (const overlay of panel.text) {
      fields(overlay, ["kind", "speaker", "text"], "格内文字");
      requireWork((overlay.kind === "caption" && overlay.speaker === null) ||
        (overlay.kind === "dialogue" && typeof overlay.speaker === "string" && CAST_ID.test(overlay.speaker) &&
          (!strict || present.has(overlay.speaker))), "旁白或对白说话人");
      length += line(overlay.text, 56, "格内文字内容");
      if (strict) requireWork(STORY_TEXT.test(overlay.text), "已确认分镜文字");
    }
    if (strict) requireWork(length <= 120 && (panel.text.length ? panel.silence === "" :
      STORY_TEXT.test(panel.silence) && ++silentCount <= 1), "已确认分镜文字或静默格");
  }
  if (strict) requireWork(used.size === cast.size, "已确认分镜含未登场角色");
  return cast;
}

function validateLettering(value, panel) {
  fields(value, ["boxes", "anchors", "action"], "排字");
  for (const box of list(value.boxes, panel.text.length, panel.text.length, "排字框数量")) {
    fields(box, ["placement", "width"], "排字框");
    requireWork(["auto", "tl", "tr", "bl", "br", "shelf"].includes(box.placement) &&
      ["auto", "narrow", "wide"].includes(box.width), "排字框位置或宽度");
  }
  requireWork(record(value.anchors), "气泡尾端");
  const anchors = Object.keys(value.anchors);
  fields(value.anchors, anchors, "气泡尾端");
  for (const id of anchors) {
    requireWork(panel.characters.includes(id), "气泡尾端角色");
    const anchor = value.anchors[id];
    fields(anchor, ["id", "x", "y"], "气泡尾端坐标");
    requireWork(anchor.id === id, "气泡尾端坐标角色");
    integer(anchor.x, 5, 95, "气泡尾端横坐标");
    integer(anchor.y, 5, 95, "气泡尾端纵坐标");
  }
  const axes = ["x", "y", "width", "height"];
  fields(value.action, axes, "动作保护区");
  for (const axis of axes) integer(value.action[axis], 0, 100, "动作保护区坐标");
}

function validateWork(work) {
  fields(work, ["version", "id", "title", "style", "segments", "chapters", "roles", "references", "selected"], "作品");
  requireWork(work.version === VERSION, "不支持的作品版本");
  text(work.title, 120, "作品标题", { min: 1 });
  requireWork(STYLES.has(work.style), "作品画风");
  const ids = new Set();
  const claim = (id, field) => {
    validId(id, field);
    requireWork(!ids.has(id), field);
    ids.add(id);
  };
  claim(work.id, "作品编号");
  let length = 0;
  for (const segment of list(work.segments, 1, 4096, "原文分段")) {
    fields(segment, ["id", "text"], "原文分段");
    claim(segment.id, "原文分段编号");
    length += text(segment.text, EXCERPT_MAX, "原文分段文字", { min: 1, mode: "raw" });
    requireWork(length <= SOURCE_MAX, "原文超过 100 万字");
  }
  const roles = new Map();
  let looksCount = 0;
  for (const role of list(work.roles, 0, 256, "角色库")) {
    fields(role, ["id", "name", "looks"], "角色");
    claim(role.id, "角色编号");
    text(role.name, 20, "角色名称", { min: 1, mode: "canonical" });
    const looks = new Map();
    for (const look of list(role.looks, 1, 256, "造型版本")) {
      fields(look, ["id", "label", "appearance", "retired"], "造型版本");
      claim(look.id, "造型版本编号");
      requireWork(++looksCount <= 4096, "造型版本总数");
      text(look.label, 32, "造型标签", { min: 1, mode: "canonical" });
      text(look.appearance, 180, "造型外观", { min: 1, mode: "canonical" });
      requireWork(typeof look.retired === "boolean", "造型退役标记");
      looks.set(look.id, look);
    }
    roles.set(role.id, { name: role.name, looks });
  }
  const assets = new Map();
  const image = (link, reference) => {
    if (link === null) return;
    fields(link, ["asset", reference ? "proof" : "key"], "图像链接");
    claim(link.asset, "图像编号（不可重复使用）");
    if (reference) pattern(link.proof, SEAL, "参考图长期凭证格式");
    else pattern(link.key, DIGEST, "分格图视觉摘要");
    assets.set(link.asset, reference ? 8 * MiB : 16 * MiB);
    requireWork(assets.size <= ASSET_MAX, "图像总数超过 4095 项");
  };
  const combinations = new Set();
  for (const ref of list(work.references, 0, ASSET_MAX, "参考图组")) {
    fields(ref, ["id", "members", "approved", "candidate", "attempt"], "参考图组");
    claim(ref.id, "参考图组编号");
    const seen = new Set();
    const combination = [];
    for (const member of list(ref.members, 1, 6, "参考图成员")) {
      fields(member, ["role", "look", "name", "label", "appearance"], "参考图成员");
      const role = roles.get(member.role);
      const look = role?.looks.get(member.look);
      requireWork(look && !seen.has(member.role) && member.name === role.name &&
        member.label === look.label && member.appearance === look.appearance, "参考图成员与角色造型版本不一致");
      seen.add(member.role);
      combination.push(member.look);
    }
    const key = combination.sort().join(":");
    requireWork(!combinations.has(key), "重复的参考图成员组合");
    combinations.add(key);
    image(ref.approved, true);
    image(ref.candidate, true);
    attempt(ref.attempt);
  }
  const cast = (value, planCast, strict = false) => {
    let last = "";
    const usedRoles = new Set();
    for (const entry of list(value, strict ? planCast.size : 0, strict ? planCast.size : 6, "分镜角色映射")) {
      fields(entry, ["id", "role", "look"], "分镜角色映射");
      const member = planCast.get(entry.id);
      const role = roles.get(entry.role);
      const look = role?.looks.get(entry.look);
      requireWork(member && look && entry.id > last && (!strict || !usedRoles.has(entry.role)), "分镜角色或造型映射不一致");
      if (strict) requireWork(member.name === role.name && member.appearance === look.appearance &&
        member.lookVersion === look.label, "已确认分镜角色与造型快照不一致");
      usedRoles.add(entry.role);
      last = entry.id;
    }
  };
  const chapters = list(work.chapters, 1, 1024, "章节");
  fields(work.selected, ["chapter", "page"], "当前选中章节或页面");
  validId(work.selected.chapter, "当前章节编号");
  if (work.selected.page !== null) validId(work.selected.page, "当前页编号");
  let hasChapter = false;
  let hasPage = work.selected.page === null;
  let sceneCount = 0;
  let pageCount = 0;
  for (const [i, chapter] of chapters.entries()) {
    fields(chapter, ["id", "title", "start", "scenes", "handoff"], "章节");
    claim(chapter.id, "章节编号");
    text(chapter.title, 120, "章节标题", { min: 1 });
    const picked = chapter.id === work.selected.chapter;
    if (picked) hasChapter = true;
    const end = i + 1 < chapters.length ? chapters[i + 1]?.start : length;
    integer(chapter.start, 0, length - 1, "章节起点");
    integer(end, chapter.start + 1, length, "章节终点");
    requireWork(i !== 0 || chapter.start === 0, "首章起点");
    const handoff = value => {
      fields(value, HANDOFF, "交接备注");
      for (const key of HANDOFF) text(value[key], 150, "交接备注文字", { mode: "multiline" });
    };
    fields(chapter.handoff, ["draft", "approved"], "交接备注状态");
    handoff(chapter.handoff.draft);
    if (chapter.handoff.approved !== null) {
      fields(chapter.handoff.approved, ["id", "data"], "已确认交接备注");
      claim(chapter.handoff.approved.id, "已确认交接备注编号");
      handoff(chapter.handoff.approved.data);
    }
    let sceneStart = chapter.start;
    for (const scene of list(chapter.scenes, 1, 4096, "场景")) {
      requireWork(++sceneCount <= 4096, "场景总数");
      fields(scene, ["id", "title", "start", "end", "summary", "approved", "attempt", "pages"], "场景");
      claim(scene.id, "场景编号");
      text(scene.title, 120, "场景标题", { min: 1 });
      requireWork(scene.start === sceneStart, "场景范围必须连续");
      integer(scene.end, scene.start + 1, Math.min(end, scene.start + EXCERPT_MAX), "场景终点");
      sceneStart = scene.end;
      text(scene.summary, 350, "场景提纲", { mode: "multiline" });
      if (scene.approved !== null) {
        fields(scene.approved, ["id", "summary"], "已确认场景提纲");
        claim(scene.approved.id, "已确认场景提纲编号");
        text(scene.approved.summary, 350, "已确认场景提纲文字", { min: 1, mode: "multiline" });
      }
      attempt(scene.attempt);
      for (const page of list(scene.pages, 0, 4096, "漫画页")) {
        requireWork(++pageCount <= 4096, "页总数");
        fields(page, ["id", "start", "end", "plan", "lettering", "slots", "cast", "draft", "approved", "context", "attempt"], "漫画页");
        claim(page.id, "漫画页编号");
        integer(page.start, scene.start, scene.end - 1, "页起点");
        integer(page.end, page.start + 1, Math.min(scene.end, page.start + EXCERPT_MAX), "页终点");
        if (picked && page.id === work.selected.page) hasPage = true;
        attempt(page.attempt);
        const planCast = page.plan === null ? new Map() : validatePlan(page.plan, work.style);
        cast(page.cast, planCast);
        const size = page.plan?.panels.length ?? 0;
        list(page.lettering, size, size, "排字与分镜格未对齐");
        list(page.slots, size, size, "图像槽与分镜格未对齐");
        for (let slotIndex = 0; slotIndex < size; slotIndex++) {
          validateLettering(page.lettering[slotIndex], page.plan.panels[slotIndex]);
          const slot = page.slots[slotIndex];
          fields(slot, ["id", "art", "candidate", "attempt"], "图像槽");
          claim(slot.id, "图像槽编号");
          image(slot.art, false);
          image(slot.candidate, false);
          attempt(slot.attempt);
        }
        if (page.context !== null) {
          fields(page.context, ["text", "stamp"], "页面策划上下文");
          text(page.context.text, EXCERPT_MAX, "页面策划上下文文字", { mode: "multiline" });
          pattern(page.context.stamp, STAMP, "页面策划上下文标记");
        }
        if (page.draft !== null) {
          fields(page.draft, ["basis", "proof", "hasPrevious"], "分镜草稿凭证");
          pattern(page.draft.basis, DIGEST, "分镜草稿摘要");
          pattern(page.draft.proof, SEAL, "分镜草稿长期凭证格式");
          requireWork(page.context !== null && page.draft.hasPrevious === Boolean(page.context.text.trim()), "分镜草稿前情标记");
        }
        requireWork((page.plan === null) === (page.draft === null) && (page.context === null) === (page.draft === null), "当前分镜、草稿与前情未对齐");
        if (page.approved !== null) {
          fields(page.approved, ["plan", "cast", "basis", "proof", "stamp"], "已确认分镜");
          requireWork(page.plan !== null, "已确认分镜缺少当前页分镜");
          pattern(page.approved.basis, DIGEST, "已确认分镜摘要");
          pattern(page.approved.proof, SEAL, "已确认分镜长期凭证格式");
          pattern(page.approved.stamp, STAMP, "已确认分镜前情标记");
          cast(page.approved.cast, validatePlan(page.approved.plan, work.style, true), true);
        }
      }
    }
    requireWork(sceneStart === end, "场景范围必须覆盖章节");
  }
  requireWork(hasChapter && hasPage, "当前选择不属于作品或章节");
  return assets;
}

function pack(work) {
  const references = validateWork(work);
  const json = JSON.stringify({ format: "comic-work", version: VERSION, work });
  const manifest = new Blob([json], { type: "application/json" });
  requireWork(manifest.size <= META_MAX, "工程元数据超过 8 MiB");
  return { references, manifest, snapshot: () => JSON.parse(json).work };
}

function assetInfo(blob, max) {
  requireWork(blob instanceof Blob && MIME_EXT.has(blob.type), "图像必须是 PNG、JPEG 或 WebP Blob");
  requireWork(blob.size > 0 && blob.size <= max, `图像须非空且不超过 ${max / MiB} MiB`);
  return { size: blob.size, type: blob.type };
}

async function inspectAsset(blob, max) {
  const info = assetInfo(blob, max);
  let bitmap;
  try {
    bitmap = await decodeRaster(blob, 256, max);
  } catch {
    throw new WorkStoreError("invalid_asset", "图像已损坏、尺寸过大，或浏览器无法解码该静态图像。");
  } finally {
    bitmap?.close();
  }
  return info;
}

function assetPath(id, type) {
  return `assets/${id}.${MIME_EXT.get(type)}`;
}

function checkBudget(manifest, ledger) {
  // 22-byte EOCD plus 30/46-byte local/central headers and both copies of each ASCII filename.
  let bytes = 22 + 76 + 2 * MANIFEST.length + manifest.size;
  for (const [id, { size, type }] of ledger) bytes += 76 + 2 * assetPath(id, type).length + size;
  if (bytes > ZIP_MAX_BYTES) throw new WorkStoreError("work_too_large", "作品工程备份不能超过 512 MiB；请减少保留的图像。");
}

function serializeZip({ manifest, references }, asset) {
  return makeZip((async function* () {
    yield { name: MANIFEST, blob: manifest };
    for (const [id, max] of references) {
      const blob = await asset(id);
      const { type } = assetInfo(blob, max);
      yield { name: assetPath(id, type), blob };
    }
  })());
}

// Also supports an in-memory work if IndexedDB is unavailable; `asset` reads by asset UUID.
export async function backupWork(work, asset) {
  return serializeZip(pack(work), asset);
}

async function unpackManifest(file) {
  const files = await readZip(file);
  const manifest = files.get(MANIFEST);
  requireWork(manifest && manifest.size <= META_MAX, "缺少有效的工程元数据（最大 8 MiB）");
  let envelope;
  try {
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    envelope = JSON.parse(utf8.decode(await manifest.arrayBuffer()));
  } catch {
    throw new WorkStoreError("invalid_work", "无法读取工程备份中的 UTF-8 元数据。");
  }
  fields(envelope, ["format", "version", "work"], "工程备份");
  requireWork(envelope.format === "comic-work" && envelope.version === VERSION, "不支持的工程备份版本");
  const references = validateWork(envelope.work);
  requireWork(files.size === references.size + 1, "工程备份图像数量不匹配");
  files.delete(MANIFEST);
  return { work: envelope.work, references, files };
}

async function unpackAssets({ references, files }) {
  const entries = new Map();
  const ledger = new Map();
  for (const [path, bytes] of files) {
    const match = path.length <= ASSET_PATH_LENGTH && /^assets\/([a-f0-9-]{36})\.(png|jpg|webp)$/.exec(path);
    requireWork(match && references.has(match[1]) && !entries.has(match[1]), "备份图像与作品链接不匹配");
    const [, id, ext] = match;
    const blob = bytes.slice(0, bytes.size, EXT_MIME.get(ext));
    ledger.set(id, await inspectAsset(blob, references.get(id)));
    entries.set(id, blob);
  }
  return { entries, ledger };
}

function conflict() {
  return new WorkStoreError("work_conflict", "作品已在其他标签页修改或替换。请备份当前编辑，然后重新打开作品。");
}

function storageError(error) {
  if (error instanceof WorkStoreError) return error;
  if (error?.name === "QuotaExceededError") return new WorkStoreError("work_quota", "浏览器存储空间不足；本次更改未保存，请先备份或释放本地空间。");
  if (error?.name === "InvalidStateError" || error?.name === "VersionError") {
    return new WorkStoreError("work_database", "作品库已关闭或格式版本不兼容。请关闭其他作品标签页并刷新。");
  }
  return new WorkStoreError("work_storage", "无法访问或保存浏览器中的作品；请检查本地存储是否可用。");
}

function request(operation) {
  return new Promise((resolve, reject) => {
    operation.onsuccess = () => resolve(operation.result);
    operation.onerror = () => reject(operation.error);
  });
}

async function transaction(db, names, mode, operation) {
  try {
    const tx = mode === "readwrite" ? db.transaction(names, mode, { durability: "strict" }) : db.transaction(names, mode);
    const done = new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      // The failing write request can carry a more specific error than transaction abort.
      tx.onerror = event => reject(event.target.error ?? tx.error);
      tx.onabort = () => reject(tx.error);
    });
    void done.catch(() => {});
    try {
      // The operation may only await requests issued by this transaction (no raster or Blob IO).
      const result = await operation(tx);
      await done;
      return result;
    } catch (error) {
      try { tx.abort(); } catch { /* IndexedDB already finished or aborted. */ }
      await done.catch(() => {});
      throw error;
    }
  } catch (error) {
    throw storageError(error);
  }
}

function openDatabase() {
  return new Promise((resolve, reject) => {
    const pending = indexedDB.open(DB, VERSION);
    let blocked = false;
    pending.onblocked = () => {
      blocked = true;
      reject(new WorkStoreError("work_database", "其他标签页阻止打开作品库，请关闭它们后刷新。"));
    };
    pending.onerror = () => reject(pending.error);
    pending.onupgradeneeded = event => {
      if (event.oldVersion !== 0 || blocked) {
        pending.transaction.abort();
        return;
      }
      const db = pending.result;
      db.createObjectStore("catalog", { keyPath: "id" });
      db.createObjectStore("works", { keyPath: "id" });
      db.createObjectStore("assets");
    };
    pending.onsuccess = () => {
      const db = pending.result;
      db.onversionchange = () => db.close();
      if (blocked) db.close();
      else resolve(db);
    };
  });
}

export async function openWorkStore() {
  let db;
  try {
    db = await openDatabase();
  } catch (error) {
    throw storageError(error);
  }
  const revisions = new WeakMap();
  const collisions = new WeakMap();
  const catalog = id => transaction(db, "catalog", "readonly", tx => request(tx.objectStore("catalog").get(id)));

  const asset = async (workId, id) => {
    validId(workId, "作品编号");
    validId(id, "图像编号");
    const blob = await transaction(db, "assets", "readonly", tx => request(tx.objectStore("assets").get([workId, id])));
    if (!(blob instanceof Blob)) throw new WorkStoreError("work_no_asset", "作品图像不存在或已移除。");
    return blob;
  };

  async function writeWork(work, expected, change) {
    const { id, title } = work;
    const revision = crypto.randomUUID();
    await transaction(db, ["catalog", "works", "assets"], "readwrite", async tx => {
      const index = tx.objectStore("catalog");
      const works = tx.objectStore("works");
      const assets = tx.objectStore("assets");
      const head = await request(index.get(id));
      if ((head?.revision ?? null) !== expected) throw conflict();
      const previous = head ? await request(works.get(id)) : null;
      requireWork(!head || (previous && Array.isArray(previous.ledger)), "本地工程索引损坏");
      const { entries, ledger, replace } = change(new Map(previous?.ledger), previous?.work);
      for (const [assetId] of previous?.ledger ?? []) {
        if (replace || !ledger.has(assetId)) assets.delete([id, assetId]);
      }
      for (const [assetId, blob] of entries) assets.add(blob, [id, assetId]);
      works.put({ id, work, ledger: [...ledger] });
      index.put({ id, title, revision });
    });
    return revision;
  }

  return {
    async list() {
      const works = await transaction(db, "catalog", "readonly", tx => request(tx.objectStore("catalog").getAll()));
      return works.map(({ id, title }) => ({ id, title }));
    },

    async load(id) {
      validId(id, "作品编号");
      const pair = await transaction(db, ["catalog", "works"], "readonly", tx => Promise.all([
        request(tx.objectStore("catalog").get(id)), request(tx.objectStore("works").get(id)),
      ]));
      const [head, stored] = pair;
      if (!head && !stored) return null;
      requireWork(stored?.work?.id === id && head?.title === stored.work.title && UUID.test(head.revision), "本地工程索引损坏");
      const references = validateWork(stored.work);
      requireWork(Array.isArray(stored.ledger) && stored.ledger.length === references.size &&
        new Set(stored.ledger.map(([assetId]) => assetId)).size === references.size &&
        stored.ledger.every(([assetId, info]) => references.has(assetId) && MIME_EXT.has(info?.type) &&
          Number.isSafeInteger(info.size) && info.size > 0 && info.size <= references.get(assetId)), "本地图像索引损坏");
      const work = restoreAttempts(stored.work);
      revisions.set(work, { id, value: head.revision });
      return work;
    },

    async save(work, { put = [], remove = [] } = {}) {
      const packed = pack(work);
      const snapshot = packed.snapshot();
      const prior = revisions.get(work);
      if (prior && prior.id !== snapshot.id) throw conflict();
      const entries = new Map();
      const added = new Map();
      const removed = new Set();
      for (const id of list(remove, 0, ASSET_MAX, "要移除的图像")) {
        validId(id, "要移除的图像编号");
        requireWork(!packed.references.has(id) && !removed.has(id), "不能移除仍被链接或重复指定的图像");
        removed.add(id);
      }
      for (const entry of list(put, 0, ASSET_MAX, "要写入的图像")) {
        fields(entry, ["id", "blob"], "要写入的图像");
        const { id, blob } = entry;
        requireWork(packed.references.has(id) && !entries.has(id), "写入图像必须有唯一的作品链接");
        added.set(id, assetInfo(blob, packed.references.get(id)));
        entries.set(id, blob);
      }
      // Blobs are immutable. Validate every new asset before opening a write transaction.
      checkBudget(packed.manifest, added);
      for (const [id, blob] of entries) await inspectAsset(blob, packed.references.get(id));
      const revision = await writeWork(snapshot, prior?.value ?? null, (previous, previousWork) => {
        requireWork(!previousWork || previousWork.style === snapshot.style, "作品画风不能更换");
        const ledger = new Map();
        for (const [id, max] of packed.references) {
          requireWork(!previous.has(id) || !added.has(id), "现有图像编号不可覆写");
          const info = added.get(id) ?? previous.get(id);
          requireWork(info && info.size <= max && MIME_EXT.has(info.type), "作品链接的图像缺失或类型不匹配");
          ledger.set(id, info);
        }
        checkBudget(packed.manifest, ledger);
        return { entries, ledger, replace: false };
      });
      revisions.set(work, { id: snapshot.id, value: revision });
    },

    asset,

    async import(file, { replace = false } = {}) {
      requireWork(typeof replace === "boolean", "替换选项");
      const unpacked = await unpackManifest(file);
      const { work } = unpacked;
      const head = await catalog(work.id);
      if (head && !replace) {
        collisions.set(file, { id: work.id, value: head.revision });
        throw new WorkStoreError("work_exists", "同编号的作品已经存在；需要明确确认替换。");
      }
      const collision = collisions.get(file);
      const expected = collision?.id === work.id ? collision.value : head?.revision ?? null;
      if (expected !== (head?.revision ?? null)) throw conflict();
      const assets = await unpackAssets(unpacked);
      restoreAttempts(work);
      const revision = await writeWork(work, expected, () => ({ ...assets, replace: true }));
      collisions.delete(file);
      revisions.set(work, { id: work.id, value: revision });
      return work;
    },

    async backup(work) {
      const packed = pack(work);
      const { id } = work;
      const prior = revisions.get(work);
      const check = async () => {
        if (prior?.id !== id || (await catalog(id))?.revision !== prior.value) throw conflict();
      };
      await check();
      let zip;
      try {
        zip = await serializeZip(packed, assetId => asset(id, assetId));
      } finally {
        // Read artwork one Blob at a time outside IDB transactions, then reject a mixed revision.
        await check();
      }
      return zip;
    },
  };
}
