import { beats, buildEditor, button, element, newLettering, scriptIssue } from "./comic-editor.js";
import { decodeRaster, drawComic } from "./comic-render.js";
import { sourceText } from "./comic-work-store.js";
import { makeZip } from "./comic-work-zip.js";
import { attemptResult, attempting, attemptText, mayRetry, workForm, workImage, workJSON } from "./work-api.js";

const encoder = new TextEncoder();
const content = /[\p{L}\p{N}]/u;
const message = (error, fallback) => error instanceof Error && error.message ? error.message : fallback;
const blankSlot = () => ({ id: crypto.randomUUID(), art: null, candidate: null, attempt: null });
const normalized = (text) => text.normalize("NFC").trim();
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const memberId = ({ role, look }) => `${role}:${look}`;
const sameMember = (a, b) => memberId(a) === memberId(b) && a.name === b.name && a.label === b.label && a.appearance === b.appearance;
const orderedSet = (members) => members.map(memberId).sort();
const protectedSlot = (slot) => slot?.art || slot?.candidate || ["unknown", "sending"].includes(slot?.attempt?.state);

function scopeFor(work, chapter, scene, page) {
  return { work: work.id, chapter: chapter.id, scene: scene.id, page: page.id };
}

function readContext(app, chapter, scene, page) {
  const { text, stamp } = app.context(chapter, scene);
  return { text, stamp: `${stamp}:${page.start}:${page.end}` };
}

function inspectContext(app, chapter, scene, page) {
  try {
    return { value: readContext(app, chapter, scene, page), reason: "" };
  } catch (error) {
    return { value: null, reason: message(error, "请先确认本场景提纲及上一章交接。") };
  }
}

function originalSource(work, start, end) {
  const parts = [];
  let offset = 0;
  for (const { text } of work.segments) {
    const points = Array.from(text);
    const next = offset + points.length;
    if (next > start && offset < end) parts.push(points.slice(Math.max(start - offset, 0), end - offset).join(""));
    offset = next;
    if (offset >= end) break;
  }
  return parts.join("");
}

function registryEntry(work, entry) {
  const role = entry && work.roles.find(({ id }) => id === entry.role);
  const look = role?.looks.find(({ id }) => id === entry.look);
  const member = look ? { role: role.id, look: look.id, name: normalized(role.name), label: normalized(look.label), appearance: normalized(look.appearance) } : null;
  return { role, look, member };
}

function approvedMember(approval, id) {
  const entry = approval.cast.find((cast) => cast.id === id);
  const role = approval.plan.characters.find((cast) => cast.id === id);
  return entry && role ? { role: entry.role, look: entry.look, name: role.name, label: role.lookVersion, appearance: role.appearance } : null;
}

function mappedPlan(work, page) {
  return {
    ...page.plan,
    characters: page.plan.characters.map((role) => {
      const { member } = registryEntry(work, page.cast.find(({ id }) => id === role.id));
      return member ? { id: role.id, name: member.name, appearance: member.appearance, lookVersion: member.label } : role;
    }),
  };
}

function mapIssue(work, page) {
  const roles = new Set();
  for (const local of page.plan.characters) {
    const { member, look } = registryEntry(work, page.cast.find(({ id }) => id === local.id));
    if (!member) return `${local.id} 未绑定作品角色与造型版本。`;
    if (look.retired) return `${local.id} 的造型「${member.label}」已停用；请在本页选择启用的版本。`;
    if (roles.has(member.role)) return "同一作品角色只能绑定到本页的一个角色 ID。";
    roles.add(member.role);
  }
  return "";
}

function layoutInputs(plan, panel) {
  return [plan.panels.length, panel.id, panel.layout];
}

function visualInputs(plan, panel, members) {
  return [plan.styleId, normalized(plan.visualStyle), layoutInputs(plan, panel), normalized(panel.scene),
    panel.positions.map(({ id, x, y }) => [id, x, y]),
    members.map(({ role, look, name, label, appearance }) => [role, look, name, label, appearance])];
}

function findReference(work, members) {
  const target = orderedSet(members);
  const matches = work.references.filter((ref) => equal(orderedSet(ref.members), target));
  const eligible = matches.filter(({ approved, members: entries }) => approved && entries.every((entry) => members.some((member) => sameMember(entry, member))));
  const label = members.map(({ name, label }) => `${name} · ${label}`).join(" + ");
  if (eligible.length === 1) return { reference: eligible[0], reason: "", label, exists: true };
  if (eligible.length > 1) return { reference: null, reason: `有多张已确认参考图匹配同一组：${label}。请在参考图中保留唯一匹配项。`, label, exists: true };
  const reason = matches.some(({ approved }) => approved) ? "已确认参考图的角色描述与当前版本不一致" : "缺少已确认的精确参考图";
  return { reference: null, reason: `${reason}：${label}。请在参考图中核对并确认${members.length === 1 ? "单人" : "群像"}参考图；不会用其他图替代。`, label, exists: matches.length > 0 };
}

async function imageKey(stamp, visual, referenceAsset) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify([stamp, visual, referenceAsset]))));
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

async function inspectSlot(app, page, panel, index, context) {
  const slot = page.slots[index];
  const { plan, approved, draft } = page;
  const result = { slot, reasons: [], reference: null, refLabel: "", key: null, keys: [] };
  if (!context.value) result.reasons.push(context.reason);
  else if (page.context?.stamp !== context.value.stamp || (approved && approved.stamp !== context.value.stamp)) {
    result.reasons.push("本页原文范围、已确认提纲或上一章交接已变；请更新本页分镜并再确认。");
  }
  if (!approved || approved.basis !== draft?.basis) result.reasons.push("当前分镜草稿未确认。");

  const current = panel.characters.map((id) => registryEntry(app.work, page.cast.find((entry) => entry.id === id)));
  const missing = current.findIndex(({ member }) => !member);
  const retired = current.findIndex(({ look }) => look?.retired);
  if (missing >= 0) result.reasons.push(`${panel.characters[missing]} 缺少角色或造型绑定。`);
  if (retired >= 0) result.reasons.push(`${panel.characters[retired]} 的造型「${current[retired].look.label}」已停用。`);
  const members = current.map(({ member }) => member);
  if (missing < 0 && new Set(members.map(({ role }) => role)).size !== members.length) result.reasons.push("同一角色在本格有重复绑定。");

  const oldPanel = approved?.plan.panels[index];
  let inputs;
  const mode = app.options?.mode;
  let reference;
  if (missing < 0) {
    inputs = visualInputs(plan, panel, members);
    if (oldPanel) {
      const oldMembers = oldPanel.characters.map((id) => approvedMember(approved, id));
      if (oldMembers.every(Boolean)) {
        const old = visualInputs(approved.plan, oldPanel, oldMembers);
        if (old[0] !== inputs[0] || old[1] !== inputs[1]) result.reasons.push("画风已修改；请确认绘图输入。");
        if (!equal(old[2], inputs[2])) result.reasons.push("格序或版式已修改；请确认绘图输入。");
        if (old[3] !== inputs[3]) result.reasons.push("镜头画面描述已修改；请确认绘图输入。");
        if (!equal(old[5], inputs[5])) result.reasons.push("在场角色或造型绑定已修改；请确认绘图输入。");
        else if (!equal(old[4], inputs[4])) result.reasons.push("人物构图坐标已修改；请确认绘图输入。");
      } else result.reasons.push("已确认分镜缺少本格绑定；请重新确认。");
    } else if (approved) result.reasons.push("本格未包含在已确认的分镜中。");

    if (retired < 0 && members.length) {
      const choice = findReference(app.work, members);
      ({ reference } = choice);
      if (mode !== "prompt" || choice.exists) result.refLabel = (members.length === 1 ? "单人参考：" : "群像参考：") + choice.label;
      if (choice.reason && mode === "reference") result.reasons.push(choice.reason);
      if (mode === "prompt" && choice.exists) result.drawBlocked = "此组已设置作品参考图，当前服务只支持提示词绘图；不会改用无参考图的请求。";
    }
  }
  if (result.reasons.length || !approved || !inputs) return result;
  result.reference = reference ?? null;
  const asset = reference?.approved.asset ?? null;
  result.key = await imageKey(approved.stamp, inputs, asset);
  result.keys = [result.key];
  // In offline reading/export there is no assurance of the provider mode. Match only
  // existing originals; this alternative never authorizes a network request.
  if (!mode && asset) result.keys.push(await imageKey(approved.stamp, inputs, null));
  return result;
}

async function inspectPage(app, chapter, scene, page) {
  const context = inspectContext(app, chapter, scene, page);
  if (!page.plan) return { context, approvalIssue: "请先生成分镜。", slots: [] };
  const approvalIssue = context.reason || (page.context?.stamp !== context.value?.stamp
    ? "分镜上下文已变；请先用新的已确认上下文更新本页。" : !page.draft ? "当前分镜没有草稿凭证；请先更新本页。" : "") ||
    scriptIssue(page.plan) || mapIssue(app.work, page);
  const slots = await Promise.all(page.plan.panels.map((panel, index) => inspectSlot(app, page, panel, index, context)));
  return { context, approvalIssue, slots };
}

const currentArt = (result) => result.keys.includes(result.slot.art?.key);
const usableCandidate = (result) => result.keys.includes(result.slot.candidate?.key);

function artStatus(result) {
  const { slot, reasons } = result;
  const status = slot.art ? currentArt(result) ? "已有可用插图。" : "旧插图已保留，当前作为草稿。" : "没有插图 · 显示分镜占位。";
  return [status, ...reasons, slot.art && !reasons.length && !currentArt(result) ? "插图对应旧的绘图输入或另一张参考图；请核对后重画。" : ""].filter(Boolean).join(" ");
}

function drawPage(canvas, app, page, state, bitmaps) {
  const plan = mappedPlan(app.work, page);
  const names = new Map(plan.characters.map(({ id, name }) => [id, name]));
  const panels = plan.panels.map((panel, index) => ({
    ...panel,
    bitmap: bitmaps.get(page.slots[index].art?.asset),
    lettering: page.lettering[index],
    text: panel.text.map((entry, i) => ({ ...entry, lettering: page.lettering[index].boxes[i] })),
  }));
  const draft = Boolean(state.approvalIssue || panels.some((panel, i) => !panel.bitmap || !currentArt(state.slots[i])));
  const layout = drawComic(canvas, plan, names, panels, (panel) => page.slots[panel.id - 1].art ? "插图不可用" : "未绘制", draft);
  return { ...layout, draft: draft || layout.warnings.length > 0 };
}

async function loadBitmap(app, id) {
  const blob = await app.asset(id);
  if (!blob?.size) throw new Error("未找到原始插图文件。");
  return decodeRaster(blob);
}

function canvasPNG(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob?.size && blob.type === "image/png") resolve(blob);
      else reject(new Error("无法导出整页 PNG；没有保存不完整文件。"));
    }, "image/png");
  });
}

export async function exportChapter(app, chapter, extension) {
  if (extension !== "zip" && extension !== "cbz") throw new Error("请选择 ZIP 或 CBZ。");
  const pages = chapter.scenes.flatMap((scene) => scene.pages.map((page) => ({ scene, page })));
  if (!pages.length) throw new Error("本章还没有漫画页。");
  const unplanned = pages.findIndex(({ page }) => !page.plan);
  if (unplanned >= 0) throw new Error(`本章第 ${unplanned + 1} 页还没有分镜；请先补齐分镜，再导出整章。`);
  const canvas = element("canvas");
  let draft = false;
  async function* entries() {
    for (const [index, { scene, page }] of pages.entries()) {
      app.signal?.throwIfAborted();
      const bitmaps = new Map();
      try {
        for (const slot of page.slots) {
          const id = slot.art?.asset;
          if (id && !bitmaps.has(id)) bitmaps.set(id, await loadBitmap(app, id));
          app.signal?.throwIfAborted();
        }
        const state = await inspectPage(app, chapter, scene, page);
        const paint = drawPage(canvas, app, page, state, bitmaps);
        draft ||= paint.draft;
        const sequence = String(index + 1).padStart(Math.max(3, String(pages.length).length), "0");
        const blob = await canvasPNG(canvas);
        app.signal?.throwIfAborted();
        yield { name: `${sequence}${paint.draft ? "-draft" : ""}.png`, blob };
      } catch (error) {
        if (app.signal?.aborted) throw error;
        throw new Error(`第 ${index + 1} 页导出中止：${message(error, "无法创建整页校样。")}`);
      } finally {
        for (const bitmap of bitmaps.values()) bitmap.close();
        canvas.width = canvas.height = 1;
      }
    }
  }
  const archive = await makeZip(entries());
  return { blob: extension === "cbz" ? archive.slice(0, archive.size, "application/vnd.comicbook+zip") : archive, draft, count: pages.length };
}

function canUseModel(app) {
  return Boolean(app.options?.enabled && ["prompt", "reference"].includes(app.options.mode));
}

function requireModel(app) {
  if (!canUseModel(app)) throw new Error("目前没有可用的漫画接口；可以继续本地编辑、阅读或导出。");
  return app.token();
}

async function beginAttempt(app, target) {
  const previous = target.attempt;
  target.attempt = attempting();
  try {
    await app.commit();
  } catch (error) {
    target.attempt = previous;
    throw error;
  }
}

async function failAttempt(app, target, error) {
  target.attempt = attemptResult(error);
  try {
    await app.commit();
  } catch (saveError) {
    target.attempt = { state: "unknown", at: Date.now(), message: "请求结果状态未能保存。" };
    throw new Error(`请求未获可用结果，且无法保存状态；请将此次视为结果未知，不要直接重复发送。${message(saveError, "")}`);
  }
  throw error;
}

async function commitResult(app, target, apply, undo, assets) {
  apply();
  target.attempt = attemptResult();
  try {
    await app.commit(assets);
  } catch (error) {
    undo();
    target.attempt = { state: "unknown", at: Date.now(), message: "已收到结果，但无法保存；原有内容没有替换。" };
    if (assets?.put.length) {
      // Supersede any failed staged puts in the controller before it saves again.
      await app.commit({ remove: assets.put.map(({ id }) => id) }).catch(() => {});
    }
    throw new Error(`已收到结果，但本地事务未提交。旧内容已保留；重新发送可能再次计费。${message(error, "")}`);
  }
}

async function requestPlan(app, chapter, scene, page) {
  const context = readContext(app, chapter, scene, page);
  const novel = sourceText(app.work, page.start, page.end);
  if (!content.test(novel) || Array.from(novel).length > 1800) throw new Error("本页原文需含有效文字，且不超过 1800 字。");
  if (!mayRetry(page.attempt)) return;
  if (page.plan && !window.confirm("更新将替换本页分镜和本地排字编辑，已存原图和候选按原格序保留并需要复核。一旦发送可能计费。继续？")) return;
  const token = requireModel(app);
  await beginAttempt(app, page);
  let generated;
  try {
    generated = await workJSON("plan", { scope: scopeFor(app.work, chapter, scene, page), novel, previous: context.text, style: app.work.style }, token, app.signal);
    if (!generated?.plan?.panels?.length || !generated?.draft?.basis || !generated?.draft?.proof) throw new Error("接口未返回可用的分镜草稿。");
  } catch (error) {
    await failAttempt(app, page, error);
  }
  const { plan, draft } = generated;
  if (page.slots.slice(plan.panels.length).some(protectedSlot)) {
    page.attempt = attemptResult();
    await app.commit();
    throw new Error("新分镜格数较少，且超出范围的格含原图、候选或结果未知的请求。原分镜没有替换；可先把需保留的镜头移到前面，再明确请求更新。");
  }
  const before = { plan: page.plan, draft: page.draft, context: page.context, slots: page.slots, lettering: page.lettering, cast: page.cast };
  const cast = plan.characters.flatMap((model) => {
    const old = before.plan?.characters.find((entry) => entry.id === model.id);
    const mapping = before.cast.find(({ id }) => id === model.id);
    const registered = registryEntry(app.work, mapping).member;
    return mapping && (old?.name === model.name || registered?.name === model.name) ? [mapping] : [];
  });
  const next = { plan, draft, context, cast, slots: plan.panels.map((_, i) => before.slots[i] ?? blankSlot()),
    lettering: plan.panels.map(({ text }) => newLettering(text)) };
  await commitResult(app, page, () => Object.assign(page, next), () => Object.assign(page, before));
  app.show(before.plan ? "已更新草稿。已有插图仍按原格序保留，请检查每格的画面、角色与参考图后再确认。" : "已生成分镜草稿。请核对原文、格序及角色绑定，再明确确认。");
}

async function approvePlan(app, chapter, scene, page) {
  const state = await inspectPage(app, chapter, scene, page);
  if (state.approvalIssue) throw new Error(state.approvalIssue);
  const { plan, proof } = await workJSON("approve", { scope: scopeFor(app.work, chapter, scene, page), draft: page.draft,
    plan: mappedPlan(app.work, page), cast: page.cast }, requireModel(app), app.signal);
  const previous = { approved: page.approved, plan: page.plan };
  page.plan = structuredClone(plan);
  page.approved = { plan, cast: structuredClone(page.cast), basis: page.draft.basis, proof, stamp: state.context.value.stamp };
  try {
    await app.commit();
  } catch (error) {
    Object.assign(page, previous);
    throw error;
  }
  app.show("已确认当前绘图输入。此步骤没有调用绘图模型；每格须单独点击绘制。");
}

async function requestPanel(app, chapter, scene, page, index) {
  const state = await inspectSlot(app, page, page.plan.panels[index], index, inspectContext(app, chapter, scene, page));
  const { slot, reference, key } = state;
  if (slot.candidate) throw new Error("请先查看并确认或丢弃候选图。旧的候选不会被覆盖。");
  if (state.drawBlocked || !key) throw new Error(state.drawBlocked || state.reasons.join(" "));
  if (!mayRetry(slot.attempt)) return;
  const token = requireModel(app);
  const approval = page.approved;
  const scope = scopeFor(app.work, chapter, scene, page);
  let fields = null;
  if (reference) {
    const spec = { work: app.work.id, reference: reference.id, style: app.work.style, members: reference.members };
    const blob = await app.asset(reference.approved.asset);
    if (!blob?.size) throw new Error("已确认参考图的原文件不可用；未发送绘图请求，也不会改用文字模式。");
    const { ticket: referenceTicket } = await workJSON("renew-reference", workForm({ spec, reference: blob, proof: reference.approved.proof }), token, app.signal);
    if (typeof referenceTicket !== "string" || !referenceTicket) throw new Error("未收到可用的参考图凭证；不会发送绘图请求。");
    fields = { spec, reference: blob, referenceTicket };
  }
  const { ticket } = await workJSON("renew", { scope, basis: approval.basis, plan: approval.plan, cast: approval.cast,
    proof: approval.proof }, token, app.signal);
  if (typeof ticket !== "string" || !ticket) throw new Error("未收到可用的分镜凭证；不会发送绘图请求。");
  const imageBody = { ticket, index: index + 1 };
  await beginAttempt(app, slot);
  let image;
  try {
    image = await workImage("panel", fields ? workForm({ ...imageBody, ...fields }) : imageBody, token, app.signal);
  } catch (error) {
    await failAttempt(app, slot, error);
  }
  image.bitmap.close();
  const asset = crypto.randomUUID();
  const value = { asset, key };
  const property = slot.art ? "candidate" : "art";
  await commitResult(app, slot, () => { slot[property] = value; }, () => { slot[property] = null; }, { put: [{ id: asset, blob: image.blob }] });
  app.show(slot.candidate ? "已保存候选图。旧插图仍用于阅读和导出；请查看候选后决定是否替换。" : `第 ${index + 1} 格已保存原始插图。`);
}

async function reviewCandidate(app, chapter, scene, page, index, candidate, accept) {
  const slot = page.slots[index];
  if (!slot || slot.candidate !== candidate) throw new Error("候选图已变；请重新查看。");
  if (accept) {
    const result = await inspectSlot(app, page, page.plan.panels[index], index, inspectContext(app, chapter, scene, page));
    if (!usableCandidate(result)) throw new Error("候选对应旧输入，不能替换当前原图；请恢复相同输入或丢弃候选。");
  }
  const old = slot.art;
  slot.candidate = null;
  if (accept) slot.art = candidate;
  try {
    // The store garbage-collects an unlinked asset, including one shared with another record.
    await app.commit();
  } catch (error) {
    slot.art = old;
    slot.candidate = candidate;
    throw error;
  }
  app.show(accept ? "已明确确认候选，并将其设为当前插图。" : "已丢弃候选；原插图没有更改。");
}

function action(container, label, fn, primary = false) {
  const control = button(label);
  if (primary) control.className = "primary";
  control.addEventListener("click", fn);
  container.append(control);
  return control;
}

function labeledSelect(parent, label, options, value, onChange) {
  const wrapper = element("label", label, "field");
  const select = element("select");
  select.replaceChildren(...options.map(([id, title]) => new Option(title, id)));
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));
  wrapper.append(select);
  parent.append(wrapper);
}

function transcriptLines(panel, names) {
  if (!panel.text.length) return [element("li", `静默：${panel.silence || "尚未填写理由"}`)];
  return panel.text.map(({ speaker, kind, text }) => element("li", `${kind === "dialogue" ? names.get(speaker) || speaker : "旁白"}：${text}`));
}

export function renderPage(root, app, chapter, scene, page) {
  const view = element("section", "", "work-page work-stack");
  const head = element("header", "", "card work-stack");
  const heading = element("h2");
  const contextHint = element("p", "", "work-proof");
  const planning = element("div", "", "actions");
  const planAttempt = element("p", attemptText(page.attempt), "work-status");
  const saveNotice = element("p", "", "work-status");
  saveNotice.setAttribute("role", "status");
  const novel = originalSource(app.work, page.start, page.end);
  const rangeLabel = `原文范围：第 ${page.start + 1}–${page.end} 字（按 Unicode 字符计，含换行）。`;
  head.append(heading, contextHint, planning, planAttempt, saveNotice);
  view.append(head);
  root.replaceChildren(view);

  let disposed = false;
  let reportSaveFailure = false;
  let lastSave = Promise.resolve();
  let canvas;
  let dialog;
  let zoomCanvas;
  let frameRequest;
  let generation = 0;
  const bitmaps = new Map();
  const alive = () => !disposed && root.contains(view);
  const cleanup = () => {
    disposed = true;
    if (frameRequest !== undefined) cancelAnimationFrame(frameRequest);
    dialog?.close();
    app.signal?.removeEventListener("abort", cleanup);
    for (const bitmap of bitmaps.values()) bitmap.close();
    bitmaps.clear();
    if (canvas) canvas.width = canvas.height = 1;
    if (zoomCanvas) zoomCanvas.width = zoomCanvas.height = 1;
    for (const preview of view.querySelectorAll(".work-art-candidate canvas")) preview.width = preview.height = 1;
  };
  app.signal?.addEventListener("abort", cleanup, { once: true });
  if (app.signal?.aborted) {
    cleanup();
    return cleanup;
  }

  const run = (fn) => {
    if (!alive() || app.busy) return;
    void app.run(async () => {
      await lastSave;
      if (reportSaveFailure) {
        await app.commit();
        reportSaveFailure = false;
      }
      await fn();
    });
  };
  const planButton = action(planning, page.plan ? "更新本页分镜" : "生成本页分镜", () => run(() => requestPlan(app, chapter, scene, page)), !page.plan);
  const normalizedSource = sourceText(app.work, page.start, page.end);
  const sourceReady = content.test(normalizedSource) && Array.from(normalizedSource).length <= 1800;
  const context = inspectContext(app, chapter, scene, page);
  planButton.disabled = !context.value || !canUseModel(app) || !sourceReady;
  contextHint.textContent = context.reason || (!sourceReady ? "请在页面设置中选取含有效文字且不超过 1800 字的范围。" : !canUseModel(app)
    ? "当前接口不可用；仍可本地阅读、编辑与导出。" : "计划使用本页原文、已确认场景提纲及上一章已确认的交接；不会发送其他原文或图像。 ");

  if (!page.plan) {
    heading.textContent = "本页 · 尚未生成分镜";
    const source = element("details", "", "card");
    source.open = true;
    source.append(element("summary", "核对原文"), element("p", rangeLabel, "hint"), element("p", novel, "edit-source"));
    if (context.value?.text) source.append(element("strong", "将使用的已确认上下文"), element("p", context.value.text, "edit-source"));
    view.append(source);
    return cleanup;
  }

  const approve = action(planning, "确认绘图输入", () => run(() => approvePlan(app, chapter, scene, page)), true);
  approve.disabled = true;
  const approval = element("p", "", "work-proof");
  head.append(approval);
  const grid = element("div", "", "work-page-grid");
  const reader = element("section", "", "card work-stack");
  const editor = element("section", "", "card work-stack");
  const edit = element("div", "", "work-stack");
  editor.append(element("h3", "编辑分镜"), element("p", "正文、文字框和气泡尾端只在本地合成。画面描述、位置、格序和造型会影响对应插图。", "hint"), edit);
  const preview = element("div", "", "preview");
  canvas = element("canvas");
  canvas.setAttribute("role", "img");
  canvas.setAttribute("aria-label", "整页漫画校样；下方提供每格放大按钮及分镜文字稿");
  canvas.hidden = true;
  preview.append(canvas);
  const previewMessage = element("p", "正在准备校样。", "work-status");
  previewMessage.setAttribute("role", "status");
  const warnings = element("ul", "", "layout-warnings");
  warnings.hidden = true;
  const transcript = element("details");
  const transcriptBody = element("ol");
  transcript.append(element("summary", "分镜文字稿（含画面说明和读序）"), transcriptBody);
  const panelList = element("div", "", "work-stack");
  reader.append(element("h3", "阅读校样"), previewMessage, preview, warnings, transcript, element("h3", "逐格查看与绘制"),
    element("p", "一次只请求所选的一格。插图为无字原图，参考图不保证人物完全一致。", "hint"), panelList);
  grid.append(reader, editor);
  view.append(grid);

  const zoomText = element("ol");
  const zoomTitle = element("h3");
  zoomTitle.id = `work-zoom-${page.id}`;
  const zoomHeader = element("header", "", "zoom-heading");
  const zoomActions = element("div", "", "zoom-nav");
  zoomCanvas = element("canvas");
  zoomCanvas.setAttribute("role", "img");
  zoomCanvas.setAttribute("aria-label", "当前格的插图和排字");
  dialog = element("dialog", "", "work-zoom");
  dialog.setAttribute("aria-labelledby", zoomTitle.id);
  zoomHeader.append(zoomTitle);
  action(zoomHeader, "关闭", () => dialog.close());
  const previous = action(zoomActions, "上一格", () => openZoom(zoomIndex - 1));
  const next = action(zoomActions, "下一格", () => openZoom(zoomIndex + 1));
  dialog.append(zoomHeader, zoomCanvas, zoomText, zoomActions);
  view.append(dialog);
  dialog.addEventListener("close", () => { zoomCanvas.width = zoomCanvas.height = 1; });

  let layout;
  let zoomIndex = 0;
  function openZoom(index) {
    const frame = layout?.frames[index];
    const panel = page.plan.panels[index];
    if (!frame || !panel) return;
    zoomIndex = index;
    const { x, y, width, height } = frame;
    zoomCanvas.width = width;
    zoomCanvas.height = height;
    zoomCanvas.getContext("2d").drawImage(canvas, x, y, width, height, 0, 0, width, height);
    zoomTitle.textContent = `第 ${panel.id} / ${page.plan.panels.length} 格 · ${beats[panel.beat]}`;
    const names = new Map(mappedPlan(app.work, page).characters.map(({ id, name }) => [id, name]));
    zoomText.replaceChildren(...transcriptLines(panel, names));
    previous.disabled = index === 0;
    next.disabled = index === layout.frames.length - 1;
    if (!dialog.open) dialog.showModal();
  }
  canvas.addEventListener("click", (event) => {
    if (!layout) return;
    const bounds = canvas.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * canvas.width / bounds.width;
    const y = (event.clientY - bounds.top) * canvas.height / bounds.height;
    const index = layout.frames.findIndex((frame) => x >= frame.x && x < frame.x + frame.width && y >= frame.y && y < frame.y + frame.height);
    if (index >= 0) openZoom(index);
  });
  dialog.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
    event.preventDefault();
    openZoom(zoomIndex + (event.key === "ArrowLeft" ? -1 : 1));
  });

  const panelSlots = new WeakMap(page.plan.panels.map((panel, i) => [panel, page.slots[i]]));
  const provisionalRoles = new Map();
  const hooks = {
    sourceNote: rangeLabel + (page.context?.stamp !== context.value?.stamp ? " 下方为此次分镜实际使用的上下文，不是最新提纲。" : ""),
    previousLabel: "本次分镜使用的已确认上下文",
    castNote: "先在作品的「角色与造型」中建立角色及版本，再为本页每个角色 ID 明确绑定。模型草案只供识别，不用作绘图人物描述。",
    roleName: (model) => registryEntry(app.work, page.cast.find(({ id }) => id === model.id)).member?.name ?? model.name,
    removePanelReason: (panel) => protectedSlot(panelSlots.get(panel)) ? "此镜头有原图、候选或结果未知的请求；为保留记录，不能删除，可以调换顺序。" : "",
    renderRole(group, model, refresh) {
      const id = model.id;
      const entry = page.cast.find((member) => member.id === id);
      const { role: boundRole, look } = registryEntry(app.work, entry);
      const role = boundRole ?? app.work.roles.find((item) => item.id === provisionalRoles.get(id));
      if (model.name || model.appearance) group.append(element("p", `分镜记录：${[model.name, model.appearance, model.lookVersion].filter(Boolean).join(" · ")}`, "hint"));
      const change = (roleId, lookId) => {
        page.cast = page.cast.filter((item) => item.id !== id);
        if (roleId && lookId) page.cast.push({ id, role: roleId, look: lookId });
        if (roleId && !lookId) provisionalRoles.set(id, roleId);
        else provisionalRoles.delete(id);
        page.cast.sort((a, b) => a.id.localeCompare(b.id));
        refresh();
      };
      labeledSelect(group, `绑定 ${id} 的作品角色`, [["", "未绑定"], ...app.work.roles.map((item) => [item.id, item.name])], role?.id ?? "", (roleId) => {
        change(roleId, role?.id === roleId ? look?.id : null);
      });
      if (role) {
        // A role selection without a look is UI-only, not a persisted Cast entry.
        labeledSelect(group, `绑定 ${id} 的造型版本`, [["", "请选择造型"], ...role.looks.map((item) => [item.id, item.label + (item.retired ? "（已停用）" : "")])], look?.id ?? "", (lookId) => {
          change(role.id, lookId);
        });
        if (look) group.append(element("p", `${role.name} · ${look.label}：${look.appearance}`, "hint"));
        else if (!role.looks.length) group.append(element("p", "这个角色尚无造型版本；请先在作品角色表中添加。", "hint"));
      }
    },
  };

  function saveEdit() {
    const ids = new Set(page.plan.characters.map(({ id }) => id));
    page.cast = page.cast.filter(({ id }) => ids.has(id));
    for (const id of provisionalRoles.keys()) if (!ids.has(id)) provisionalRoles.delete(id);
    page.slots = page.plan.panels.map((panel) => {
      if (!panelSlots.has(panel)) panelSlots.set(panel, blankSlot());
      return panelSlots.get(panel);
    });
    saveNotice.textContent = "正在保存本地编辑…";
    saveNotice.className = "work-status";
    const pending = app.commit();
    lastSave = pending.then(() => {
      if (lastSave !== settled) return;
      reportSaveFailure = false;
      if (alive()) saveNotice.textContent = "本地编辑已保存。";
    }, (error) => {
      if (lastSave !== settled) return;
      reportSaveFailure = true;
      if (alive()) {
        saveNotice.className = "error";
        saveNotice.textContent = message(error, "本地编辑未保存。请勿关闭此页。");
      }
    });
    const settled = lastSave;
    schedule();
  }

  const panelViews = new Map();
  const bitmapErrors = new Map();
  let readingImages = page.slots.some(({ art }) => art);
  function syncControls(state) {
    if (state.slots.some(({ slot }) => !panelViews.has(slot.id)) || panelViews.size !== state.slots.length) {
      for (const [id, item] of panelViews) {
        if (state.slots.some(({ slot }) => slot.id === id)) continue;
        panelViews.delete(id);
        item.root.remove();
      }
      for (const { slot } of state.slots) if (!panelViews.has(slot.id)) panelViews.set(slot.id, buildSlotView(slot));
    }
    for (const [i, result] of state.slots.entries()) {
      const { slot } = result;
      const panel = page.plan.panels[i];
      const item = panelViews.get(slot.id);
      if (panelList.children[i] !== item.root) panelList.insertBefore(item.root, panelList.children[i] ?? null);
      item.title.textContent = `第 ${panel.id} 格 · ${beats[panel.beat]}`;
      const problems = bitmapErrors.get(slot.art?.asset);
      item.status.textContent = [artStatus(result), result.drawBlocked, problems].filter(Boolean).join(" ");
      item.note.textContent = result.reference ? `${result.refLabel}（已确认原图）` : "";
      item.attempt.textContent = attemptText(slot.attempt);
      item.zoom.disabled = !layout;
      item.zoom.setAttribute("aria-label", `放大第 ${panel.id} 格`);
      item.draw.textContent = slot.art ? "重画此格" : "绘制此格";
      item.draw.disabled = !result.key || Boolean(result.drawBlocked) || !canUseModel(app) || Boolean(slot.candidate);
      item.draw.setAttribute("aria-label", `${item.draw.textContent}：第 ${panel.id} 格`);
      item.accept.disabled = !item.seen || !usableCandidate(result);
      item.candidateStatus.textContent = slot.candidate && !usableCandidate(result) ? "候选对应旧输入，不能确认替换；可查看或丢弃。" : "";
    }
  }

  function buildSlotView(slot) {
    const root = element("section", "", "work-panel work-stack");
    const title = element("h4");
    const status = element("p", "", "work-status");
    const note = element("p", "", "hint");
    const attempt = element("p", "", "hint");
    const controls = element("div", "", "actions");
    const slotIndex = () => page.slots.indexOf(slot);
    const zoom = action(controls, "放大此格", () => openZoom(slotIndex()));
    const draw = action(controls, "绘制此格", () => run(() => requestPanel(app, chapter, scene, page, slotIndex())), true);
    root.append(title, status, note, attempt, controls);
    const candidate = slot.candidate;
    const section = element("div", "", "work-art-candidate work-stack");
    const candidateStatus = element("p", "", "hint");
    const candidateCanvas = element("canvas");
    candidateCanvas.hidden = true;
    candidateCanvas.setAttribute("role", "img");
    candidateCanvas.setAttribute("aria-label", "此格待确认的无字候选插图");
    const candidateNotice = element("p", "", "work-status");
    candidateNotice.setAttribute("role", "status");
    const choices = element("div", "", "actions");
    const accept = action(choices, "确认替换原图", () => run(() => reviewCandidate(app, chapter, scene, page, slotIndex(), candidate, true)));
    accept.disabled = true;
    action(choices, "丢弃候选", () => run(() => reviewCandidate(app, chapter, scene, page, slotIndex(), candidate, false)));
    const item = { root, title, status, note, attempt, zoom, draw, accept, candidateStatus, seen: false };
    if (candidate) {
      const show = action(controls, "查看候选图", async () => {
        section.hidden = !section.hidden;
        show.setAttribute("aria-expanded", String(!section.hidden));
        if (section.hidden || item.seen) return;
        show.disabled = true;
        candidateNotice.textContent = "正在读取候选原图…";
        let bitmap;
        try {
          bitmap = await loadBitmap(app, candidate.asset);
          if (!alive() || !root.isConnected) return;
          const scale = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
          candidateCanvas.width = Math.max(1, Math.round(bitmap.width * scale));
          candidateCanvas.height = Math.max(1, Math.round(bitmap.height * scale));
          candidateCanvas.getContext("2d").drawImage(bitmap, 0, 0, candidateCanvas.width, candidateCanvas.height);
          candidateCanvas.hidden = false;
          candidateNotice.textContent = "候选预览 · 当前校样和导出仍保留原图。";
          item.seen = true;
          schedule();
        } catch (error) {
          candidateNotice.textContent = message(error, "无法预览候选图；原图没有更改。");
        } finally {
          bitmap?.close();
          show.disabled = false;
        }
      });
      section.id = `work-candidate-${slot.id}`;
      section.hidden = true;
      show.setAttribute("aria-expanded", "false");
      show.setAttribute("aria-controls", section.id);
      section.append(candidateCanvas, candidateNotice, candidateStatus, choices);
      root.append(section);
    }
    return item;
  }

  async function paint() {
    const current = ++generation;
    const state = await inspectPage(app, chapter, scene, page);
    if (!alive() || generation !== current) return;
    const plan = mappedPlan(app.work, page);
    heading.textContent = plan.title || "本页 · 暂无标题";
    approval.textContent = state.approvalIssue || (page.approved?.basis === page.draft?.basis && page.approved
      ? "已确认快照可用于未改动的格；画面变动请重新确认，排字变动不影响绘图凭证。" : "分镜尚未确认，不会发送绘图请求。");
    approve.disabled = Boolean(state.approvalIssue || !canUseModel(app));
    const names = new Map(plan.characters.map(({ id, name }) => [id, name]));
    transcriptBody.replaceChildren(...plan.panels.map((panel) => {
      const row = element("li");
      const entries = element("ol");
      entries.append(...transcriptLines(panel, names));
      row.append(element("strong", `第 ${panel.id} 格 · ${beats[panel.beat]}`), element("p", panel.scene), entries);
      return row;
    }));
    try {
      layout = drawPage(canvas, app, page, state, bitmaps);
      canvas.hidden = false;
      previewMessage.textContent = readingImages ? "正在读取本页插图；暂无插图的格先显示占位。" : layout.draft ? "草稿校样 · 未绘制、旧插图、未确认输入或排版提醒。" : "完成页 · 点击画面或使用下方按钮放大。";
      warnings.replaceChildren(...layout.warnings.map((text) => element("li", text)));
      warnings.hidden = !layout.warnings.length;
    } catch (error) {
      layout = null;
      canvas.hidden = warnings.hidden = true;
      canvas.width = canvas.height = 1;
      previewMessage.textContent = message(error, "无法绘制校样，仍可继续阅读分镜文字稿。");
    }
    if (dialog.open) {
      if (layout?.frames[zoomIndex]) openZoom(zoomIndex);
      else dialog.close();
    }
    syncControls(state);
  }

  function schedule() {
    generation++;
    if (!alive() || frameRequest !== undefined) return;
    frameRequest = requestAnimationFrame(() => {
      frameRequest = undefined;
      void paint().catch((error) => {
        if (alive()) previewMessage.textContent = message(error, "无法更新校样；本地分镜文字仍可编辑。");
      });
    });
  }

  buildEditor(edit, { plan: page.plan, lettering: page.lettering, novel, previous: page.context?.text }, saveEdit, hooks);
  schedule();
  void (async () => {
    for (const id of new Set(page.slots.map(({ art }) => art?.asset).filter(Boolean))) {
      if (!alive()) break;
      try {
        const bitmap = await loadBitmap(app, id);
        if (!alive()) { bitmap.close(); break; }
        bitmaps.set(id, bitmap);
      } catch (error) {
        bitmapErrors.set(id, `无法显示原图：${message(error, "本地文件读取失败。")}`);
      }
      schedule();
    }
    readingImages = false;
    schedule();
  })();
  return cleanup;
}
