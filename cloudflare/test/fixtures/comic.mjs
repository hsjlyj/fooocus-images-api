import { Response } from "miniflare";

// Paste into /comic/ in the local preview. The mock does not send this story anywhere.
export const NOVEL = "夜里的雾封住了最后一班渡船。小满提着红纸灯在码头等候，渡工阿潮把一张盐渍地图交给她，说：‘潮退石出，把灯举高。’小满指着图角说：‘那是祖母画的灯塔！’她把灯举过头顶。潮水退去，一座通往灯塔的石桥从海面慢慢显露。";
export const PREVIOUS = "傍晚，小满在祖母的房间找到一盏红纸灯，灯座底下压着写有灯塔的旧信。她带上灯，去码头赶最后一班渡船。";
export const SILENT_NOVEL = "夜里的雾困住渡船。小满独自在堤岸寻找渡口，脚下的浪渐渐退去。她停下脚步，俯身捡起一枚贝壳。原先被潮水淹没的石阶在远处浮现。";
export const FIVE_PANEL_NOVEL = NOVEL.replace("她把灯举过头顶。", "雾漫过木桩，她走到码头尽头，先遮住红纸灯的火苗，再把灯稳稳举过头顶。");

export const AUTO_VISUAL_STYLE = "Two-color coastal woodcut, with ink-blue shadows and vermilion highlights.";
export const URL_PANEL_SCENE = "A moonlit stone bridge emerges between the waves.";

export function previewPlan(visualStyle = AUTO_VISUAL_STYLE, { previous = "", silent = false, five = false } = {}) {
  const characters = [{ id: "C1", name: "小满", appearance: "cropped black hair, mustard raincoat, red paper lantern", lookVersion: "V1" }];
  const caption = (text) => ({ kind: "caption", speaker: null, text });
  const dialogue = (speaker, text) => ({ kind: "dialogue", speaker, text });
  const c1 = { id: "C1", x: 30, y: 52 };
  const arrival = {
    id: 1, layout: "wide", beat: "opening", characters: ["C1"], positions: [c1], scene: "A wooden pier swallowed by blue fog.",
    silence: "", text: [caption("夜里的雾封住了渡船。小满提着红纸灯，在码头寻找另一条路。")],
  };
  const landing = {
    id: five ? 5 : 4, layout: "wide", beat: "landing", characters: [], positions: [], scene: URL_PANEL_SCENE,
    silence: "", text: [caption("潮水退开，石桥从水下露出，一直伸向灯塔。")],
  };
  const context = {
    prior: previous ? "小满循着旧信的线索，带上祖母房间的红纸灯去赶渡船。" : "",
    who: "小满与渡工阿潮", when: "夜里", where: "海边码头", goal: "寻路前往灯塔",
    cause: "雾阻渡船；阿潮递上地图，小满辨认出灯塔。", turn: "小满举起红纸灯，海潮退去。", landing: "通往灯塔的石桥显露。",
  };
  if (silent) {
    return {
      title: "退潮之后", visualStyle, characters, context: { ...context, who: "小满", where: "堤岸", goal: "寻找渡口",
        cause: "夜雾困住渡船，小满来到堤岸。", turn: "浪退下去，小满停步捡起贝壳。", landing: "远处露出原先淹没的石阶。" },
      panels: [
        { ...arrival, text: [caption("雾困住了渡船，小满沿堤岸寻找渡口。")] },
        { ...arrival, id: 2, beat: "turn", scene: "Close view of C1 picking up a shell on the ebbing shore.",
          silence: "停在捡起贝壳的一瞬，让读者跟着小满一起看海潮退去。", text: [] },
        { ...landing, id: 3, scene: "Empty stone steps appear in the distance at low tide.", text: [caption("原先淹没的石阶浮出了水面。")] },
      ],
    };
  }
  characters.push({ id: "C2", name: "阿潮", appearance: "silver braid, indigo ferry coat, brass clasp", lookVersion: "V1" });
  const handoff = {
    id: 2, layout: "regular", beat: "progress", characters: ["C1", "C2"],
    positions: [{ id: "C1", x: 74, y: 61 }, { id: "C2", x: 25, y: 52 }],
    scene: "The ferryman hands over a salt-stained map.", silence: "",
    text: [dialogue("C2", "潮退石出，把灯举高。"), dialogue("C1", "那是祖母画的灯塔！")],
  };
  const lamp = {
    id: five ? 4 : 3, layout: five ? "wide" : "regular", beat: "turn", characters: ["C1"],
    positions: [{ id: "C1", x: 63, y: 54 }], scene: "C1 holds the lantern high at the end of the pier.",
    silence: "", text: [caption("小满举起了红纸灯。")],
  };
  const sheltered = { ...lamp, id: 3, layout: "regular", beat: "progress", scene: "Close view of C1 shielding the lantern flame.",
    text: [caption("雾漫过木桩。她先遮住灯里的火苗。")] };
  return { title: "潮汐把桥还给我们", visualStyle, context, characters,
    panels: [arrival, handoff, ...(five ? [sheltered] : []), lamp, landing] };
}

export function chatCompletion(content) {
  return Response.json({ choices: [{ message: { role: "assistant", content } }] });
}

export function previewCompletion({ body }) {
  const { messages } = JSON.parse(body);
  const { novel, previous } = JSON.parse(messages.find(({ role }) => role === "user").content);
  const system = messages.find(({ role }) => role === "system")?.content ?? "";
  // Presets lock the style in the trusted system prompt; auto makes the planner supply one.
  const preset = system.includes("FIXED VISUAL STYLE");
  return chatCompletion(JSON.stringify(previewPlan(preset ? "" : AUTO_VISUAL_STYLE, {
    previous, silent: novel === SILENT_NOVEL, five: novel === FIVE_PANEL_NOVEL,
  })));
}
