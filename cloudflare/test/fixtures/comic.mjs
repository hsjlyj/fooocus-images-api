import { Response } from "miniflare";

// Paste into /comic/ in the local preview. The mock does not send this story anywhere.
export const NOVEL = "雾封住了最后一班渡船。小满提着红纸灯在码头等候，渡工阿潮把一张盐渍地图交给她。她从图中认出祖母画的灯塔，听完阿潮的叮嘱，把灯举过头顶。潮水退去，一座通往灯塔的石桥从海面慢慢显露。";

export const AUTO_VISUAL_STYLE = "Two-color coastal woodcut, with ink-blue shadows and vermilion highlights.";
export const URL_PANEL_SCENE = "A moonlit stone bridge emerges between the waves.";

export function previewPlan(visualStyle = AUTO_VISUAL_STYLE) {
  return {
    title: "潮汐把桥还给我们",
    visualStyle,
    characters: [
      { id: "C1", name: "小满", appearance: "cropped black hair, mustard raincoat, red paper lantern" },
      { id: "C2", name: "阿潮", appearance: "silver braid, indigo ferry coat, brass clasp" },
    ],
    panels: [
      {
        id: 1, layout: "wide", characters: ["C1"], scene: "A wooden pier swallowed by blue fog.",
        text: [{ kind: "caption", speaker: null, text: "雾从海上缓缓爬来，把最后一班渡船、码头上的脚印和远处的钟声，一起藏进又湿又冷的夜色里。" }],
      },
      {
        id: 2, layout: "regular", characters: ["C1", "C2"], scene: "The ferryman hands over a salt-stained map.",
        text: [
          { kind: "dialogue", speaker: "C2", text: "别看海面上的倒影。等你听见钟响三次，再把手里的灯举过头顶，照亮那些被海水藏起来的石头。" },
          { kind: "dialogue", speaker: "C1", text: "那是祖母画的灯塔，我认得！" },
        ],
      },
      {
        id: 3, layout: "regular", characters: ["C1"], scene: "The girl stands at the end of the pier, holding the lantern high.",
        text: [{ kind: "dialogue", speaker: "C1", text: "祖母，如果你在等我，就让我看见回家的路。" }],
      },
      {
        id: 4, layout: "wide", characters: [], scene: URL_PANEL_SCENE,
        text: [{ kind: "caption", speaker: null, text: "潮水悄悄让开，石桥从水下露出脊背，一直伸向天边那座仍然亮着一盏小灯的老灯塔。" }],
      },
    ],
  };
}

export function chatCompletion(content) {
  return Response.json({ choices: [{ message: { role: "assistant", content } }] });
}

export function previewCompletion({ body }) {
  const { messages } = JSON.parse(body);
  const system = messages.find(({ role }) => role === "system")?.content ?? "";
  // Presets lock the style in the trusted system prompt; auto makes the planner supply one.
  const preset = system.includes("FIXED VISUAL STYLE");
  return chatCompletion(JSON.stringify(previewPlan(preset ? "" : AUTO_VISUAL_STYLE)));
}
