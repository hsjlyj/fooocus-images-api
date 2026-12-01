export const beats = { opening: "开场", progress: "发展", turn: "转折", landing: "落点" };
const contextLabels = { prior: "相关前文", who: "谁", when: "时间", where: "地点", goal: "目标", cause: "起因与阻碍", turn: "关键变化", landing: "原文落点" };
const placementOptions = { auto: "自动避让", tl: "左上", tr: "右上", bl: "左下", br: "右下", shelf: "格底文字区" };
const widthOptions = { auto: "标准", narrow: "较窄", wide: "较宽" };
const effectiveText = /[\p{L}\p{N}]/u;

export function element(tag, text = "", className = "") {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function details(title, open = false) {
  const node = element("details");
  node.open = open;
  node.append(element("summary", title));
  return node;
}

export function button(text, action) {
  const node = element("button", text, "secondary");
  node.type = "button";
  if (action) node.dataset.action = action;
  return node;
}

function input(label, path, value, save, { options, min, max, rows, type = "text", local = false } = {}) {
  const node = element(options ? "select" : rows ? "textarea" : "input");
  const wrapper = element("label", label);
  if (options) node.replaceChildren(...Object.entries(options).map(([id, name]) => new Option(name, id)));
  else if (rows) node.rows = rows;
  else node.type = type;
  if (type === "number") {
    node.min = min;
    node.max = max;
    node.step = 1;
  } else if (max) {
    // HTML lengths are UTF-16; keep parity with the server's Unicode code point limits.
    node.maxLength = max * 2;
  }
  node.dataset.edit = path;
  if (type === "checkbox") node.checked = value;
  else node.value = value;
  const eventName = options || type === "checkbox" ? "change" : "input";
  node.addEventListener(eventName, () => {
    if (type === "number") {
      if (!node.validity.valid || node.value === "") return;
      save(Number(node.value), local);
    } else {
      save(type === "checkbox" ? node.checked : node.value.replace(/[\n\r]+/g, " "), local);
    }
  });
  if (type === "checkbox") wrapper.prepend(node);
  else wrapper.append(node);
  return wrapper;
}

function renumber(panels) {
  panels.forEach((panel, i) => {
    panel.id = i + 1;
    panel.layout = panels.length >= 4 && (i === 1 || i === 2) ? "regular" : "wide";
    panel.beat = i === 0 ? "opening" : i === panels.length - 1 ? "landing" : i === panels.length - 2 ? "turn" : "progress";
  });
}

export function scriptIssue(plan) {
  let silence = false;
  const lengthOf = (text) => [...text.trim()].length;
  if (!lengthOf(plan.title) || lengthOf(plan.title) > 36) return "页标题需为 1–36 字。";
  for (const panel of plan.panels) {
    const hint = `第 ${panel.id} 格：`;
    if (!panel.text.length) {
      if (silence || !effectiveText.test(panel.silence) || lengthOf(panel.silence) > 80) return `${hint}只允许一格有意静默，且需提供 1–80 字的有效静默理由。`;
      silence = true;
    } else if (panel.silence || panel.text.reduce((sum, { text }) => sum + lengthOf(text), 0) > 120 || panel.text.some(({ kind, speaker, text }) =>
      !effectiveText.test(text) || lengthOf(text) > 56 || (kind === "dialogue" && !panel.characters.includes(speaker)))) {
      return `${hint}每条文字需为 1–56 字、每格最多 120 字；对白必须有在场的说话人。`;
    }
  }
  return "";
}

export function buildEditor(root, current, onEdit, hooks = {}) {
  const { plan, novel, previous } = current;
  const opened = new Set([...root.querySelectorAll("details[open]")].map((item) => item.dataset.section));
  const before = root.childElementCount === 0;
  const refresh = (pref) => {
    onEdit();
    buildEditor(root, current, onEdit, hooks);
    const section = pref && root.querySelector(`[data-section="${pref}"]`);
    if (section) {
      section.open = true;
      section.querySelector("summary").focus({ preventScroll: true });
    }
  };
  const field = (label, path, object, key, options) => input(label, path, object[key], (value) => {
    if (object[key] === value) return;
    object[key] = value;
    onEdit();
  }, options);
  const section = (id, title, expanded = false) => {
    const node = details(title, opened.has(id) || (before && expanded));
    node.dataset.section = id;
    return node;
  };
  const source = section("source", "核对原文");
  source.append(element("p", novel, "edit-source"));
  if (hooks.sourceNote) source.append(element("p", hooks.sourceNote, "hint"));
  if (previous) source.append(element("strong", hooks.previousLabel ?? "紧接的前文"), element("p", previous, "edit-source"));
  const story = section("story", "标题与故事线", true);
  story.append(field("标题", "title", plan, "title", { max: 36 }));
  if (plan.styleId === "auto") story.append(field("画风描述", "visualStyle", plan, "visualStyle", { max: 220, rows: 2 }));
  for (const [key, label] of Object.entries(contextLabels)) {
    if (key !== "prior" || previous) story.append(field(label, `context.${key}`, plan.context, key, { max: 110 }));
  }

  const castEditor = section("cast", "角色卡 · 身份与造型");
  castEditor.append(element("p", hooks.castNote ?? "角色 ID 在当前页保持稳定。更换服饰或外观时，请注明造型版本。", "hint"));
  const changes = element("div", "", "actions");
  const maxCharacters = 6;
  if (plan.characters.length < maxCharacters) {
    const add = button("添加角色");
    add.addEventListener("click", () => {
      const ids = new Set(plan.characters.map(({ id }) => id));
      const id = Array.from({ length: maxCharacters }, (_, i) => `C${i + 1}`).find((candidate) => !ids.has(candidate));
      plan.characters.push({ id, name: "", appearance: "", lookVersion: "日常装-v1" });
      plan.characters.sort((a, b) => a.id.localeCompare(b.id));
      refresh("cast");
    });
    changes.append(add);
  }
  for (const [i, role] of plan.characters.entries()) {
    const group = element("div", "", "edit-lines");
    group.append(element("strong", role.id));
    if (hooks.renderRole) hooks.renderRole(group, role, () => refresh("cast"));
    else group.append(field("角色姓名", `characters.${i}.name`, role, "name", { max: 20 }),
      field("脸、发型、体态、服装及辨识物", `characters.${i}.appearance`, role, "appearance", { max: 180, rows: 3 }),
      field("造型版本", `characters.${i}.lookVersion`, role, "lookVersion", { max: 32 }));
    const drop = button(`移除角色 ${role.id}`);
    drop.disabled = plan.panels.some((panel) => panel.characters.includes(role.id));
    drop.title = "先从相关镜头中移除角色";
    drop.addEventListener("click", () => {
      plan.characters.splice(i, 1);
      refresh("cast");
    });
    group.append(drop);
    castEditor.append(group);
  }
  castEditor.append(changes);

  const shots = plan.panels.map((panel, i) => {
    const path = `panels.${i}`;
    const id = `shot-${i}`;
    const node = section(id, `第 ${panel.id} 格 · ${beats[panel.beat]}`, i === 0);
    const local = current.lettering[i];
    node.append(field("画面：时地、镜头、动作、表情、道具和留白", `${path}.scene`, panel, "scene", { max: 240, rows: 4 }));
    const cast = element("div", "", "edit-grid");
    for (const role of plan.characters) {
      cast.append(input(`在场：${role.id} ${hooks.roleName?.(role) ?? role.name}`, `${path}.cast.${role.id}`, panel.characters.includes(role.id), (include) => {
        if (include) {
          panel.characters.push(role.id);
          panel.positions.push({ id: role.id, x: Math.min(85, 28 + 12 * (panel.positions.length)), y: 50 });
        } else {
          panel.characters = panel.characters.filter((entry) => entry !== role.id);
          panel.positions = panel.positions.filter((entry) => entry.id !== role.id);
          delete local.anchors[role.id];
        }
        refresh(id);
      }, { type: "checkbox" }));
    }
    if (plan.characters.length) node.append(cast);
    const pct = { type: "number", min: 5, max: 95 };
    for (const [j, pos] of panel.positions.entries()) {
      const row = element("div", "", "edit-grid");
      row.append(field(`${pos.id} 构图横向 %`, `${path}.positions.${j}.x`, pos, "x", pct),
        field(`${pos.id} 构图纵向 %`, `${path}.positions.${j}.y`, pos, "y", pct));
      node.append(row);
    }
    if (!panel.text.length) node.append(field("静默理由：画面如何传达故事？", `${path}.silence`, panel, "silence", { max: 80 }));
    for (const [j, entry] of panel.text.entries()) {
      const linePath = `${path}.text.${j}`;
      const line = element("div", "", "edit-lines");
      const words = element("strong", `第 ${j + 1} 条文字`);
      const speakerOptions = { caption: "旁白（无说话人）" };
      for (const role of plan.characters) if (panel.characters.includes(role.id)) speakerOptions[role.id] = `${role.id} ${hooks.roleName?.(role) ?? role.name} · 对白`;
      if (entry.kind === "dialogue" && !Object.hasOwn(speakerOptions, entry.speaker)) speakerOptions[entry.speaker] = `${entry.speaker} · 不在场，请更正`;
      line.append(words, input("旁白或说话人", `${linePath}.speaker`, entry.speaker ?? "caption", (value) => {
        entry.kind = value === "caption" ? "caption" : "dialogue";
        entry.speaker = entry.kind === "dialogue" ? value : null;
        onEdit();
      }, { options: speakerOptions }), field("正文（对白请核对原话）", `${linePath}.text`, entry, "text", { max: 56, rows: 2 }));
      const box = local.boxes[j];
      const placement = element("div", "", "edit-grid");
      placement.append(field("文字框位置", `${linePath}.placement`, box, "placement", { options: placementOptions }),
        field("文字框宽度", `${linePath}.width`, box, "width", { options: widthOptions }));
      line.append(placement);
      const remove = button("移除此条文字");
      remove.addEventListener("click", () => {
        panel.text.splice(j, 1);
        local.boxes.splice(j, 1);
        refresh(id);
      });
      line.append(remove);
      node.append(line);
    }
    if (panel.text.length < 3) {
      const add = button("添加旁白或对白");
      add.addEventListener("click", () => {
        panel.text.push({ kind: "caption", speaker: null, text: "" });
        panel.silence = "";
        local.boxes.push({ placement: "auto", width: "auto" });
        refresh(id);
      });
      node.append(add);
    }
    const protect = details("排字保护区与气泡尾端（不重画）");
    protect.append(element("p", "根据实际插图微调嘴部坐标；填写一个动作保护区，宽或高为零时不启用。", "hint"));
    for (const [j, pos] of panel.positions.entries()) {
      const anchor = local.anchors[pos.id];
      const coords = element("div", "", "edit-grid");
      for (const [axis, label] of [["x", "横向"], ["y", "纵向"]]) {
        coords.append(input(`${pos.id} 尾端${label} %`, `${path}.anchors.${j}.${axis}`, anchor?.[axis] ?? pos[axis], (value) => {
          local.anchors[pos.id] ??= { ...pos };
          local.anchors[pos.id][axis] = value;
          onEdit();
        }, pct));
      }
      protect.append(coords);
    }
    const action = element("div", "", "edit-grid");
    for (const [key, label] of [["x", "左边"], ["y", "顶部"], ["width", "宽度"], ["height", "高度"]]) {
      action.append(field(`动作保护区${label} %`, `${path}.action.${key}`, local.action, key, { type: "number", min: 0, max: 100 }));
    }
    protect.append(action);
    node.append(protect);

    const order = element("div", "", "actions");
    for (const [label, next] of [["上移该镜头", i - 1], ["下移该镜头", i + 1]]) {
      if (next < 0 || next >= plan.panels.length) continue;
      const move = button(label);
      move.addEventListener("click", () => {
        [plan.panels[i], plan.panels[next]] = [plan.panels[next], plan.panels[i]];
        [current.lettering[i], current.lettering[next]] = [current.lettering[next], current.lettering[i]];
        renumber(plan.panels);
        refresh(`shot-${next}`);
      });
      order.append(move);
    }
    if (plan.panels.length > 3) {
      const drop = button("删除该镜头");
      const blocked = hooks.removePanelReason?.(panel);
      drop.disabled = Boolean(blocked);
      if (blocked) drop.title = blocked;
      drop.addEventListener("click", () => {
        plan.panels.splice(i, 1);
        current.lettering.splice(i, 1);
        renumber(plan.panels);
        refresh(`shot-${Math.min(i, plan.panels.length - 1)}`);
      });
      order.append(drop);
      if (blocked) node.append(element("p", blocked, "hint"));
    }
    node.append(order);
    return node;
  });
  const addShot = button("添加镜头");
  addShot.hidden = plan.panels.length >= 5;
  addShot.addEventListener("click", () => {
    const index = plan.panels.length - 1;
    const text = [{ kind: "caption", speaker: null, text: "" }];
    plan.panels.splice(index, 0, { id: 0, layout: "wide", beat: "turn", characters: [], positions: [], scene: "", silence: "", text });
    current.lettering.splice(index, 0, newLettering(text));
    renumber(plan.panels);
    refresh(`shot-${index}`);
  });
  root.replaceChildren(source, story, castEditor, ...shots, addShot);
}

export function newLettering(text) {
  return { boxes: text.map(() => ({ placement: "auto", width: "auto" })), anchors: {}, action: { x: 25, y: 35, width: 0, height: 0 } };
}
