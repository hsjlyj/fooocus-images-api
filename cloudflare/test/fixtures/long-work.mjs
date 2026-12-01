import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { Response } from "miniflare";
import { AUTO_VISUAL_STYLE, chatCompletion, previewCompletion, previewPlan } from "./comic.mjs";

export const LONG_TXT = readFileSync(new URL("./long-work.txt", import.meta.url), "utf8");
export const LONG_SOURCE = LONG_TXT.trim().split("\n\n");
export const REVIEWED_PROP = "已审交接：铜钥匙锁在红纸灯底座，带去潮井";
const beats = [
  ["木桩", "灯下的地图", "把灯举高。", "C2", "阿潮在灯下展开盐渍地图，铜钥匙的标记显现。"],
  ["系船铃", "桥下的钥匙", "它在桥下。", "C1", "小满从桥下解下一枚铜钥匙，收在红纸灯底座。"],
  ["退潮把", "去潮井找门", "去潮井找门。", "C1", "退潮露出桥头，小满带上地图和铜钥匙前往潮井。"],
  ["半圆石纹", "潮井石门", "缺口朝上。", "C1", "小满从灯底座取出铜钥匙，钥匙转过半圈，石门松开。"],
  ["水印", "缝里的排水环", "先拉这里。", "C2", "排水环拉起，石墙上的箭头露出水面。"],
  ["朝镜", "红灯照向前路", "下次还要用。", "C1", "小满收好铜钥匙和地图，两人循光登上石阶。"],
];
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function longOutline(index) {
  return { summary: beats[index][4], handoff: {
    time: index < 3 ? "退潮时" : "退潮后", place: index < 3 ? "雾中渡口" : "潮井石门",
    characters: "小满找门，阿潮知道盐渍地图上的标记。", props: "铜钥匙和红纸灯", threads: "盐渍地图上的箭头", looks: "两人造型不变",
  } };
}

export function longCompletion({ body }) {
  const { messages } = JSON.parse(body);
  const { novel, previous } = JSON.parse(messages[1].content);
  const index = beats.findIndex(([marker]) => novel.includes(marker));
  if (index < 0) return previewCompletion({ body });
  if (messages[0].content.includes("ONE selected scene segment")) return chatCompletion(JSON.stringify(longOutline(index)));
  const [, title, speech, speaker, summary] = beats[index];
  const value = previewPlan(messages[0].content.includes("FIXED VISUAL STYLE") ? "" : AUTO_VISUAL_STYLE, { previous });
  value.title = title;
  value.context = { prior: previous ? "相关已审场景与前情" : "", who: "小满与阿潮", when: "退潮时", where: index < 3 ? "渡口" : "潮井",
    goal: "循地图找到潮井的门", cause: "灯与地图提供线索", turn: summary, landing: summary };
  value.panels.forEach((panel, offset) => {
    panel.scene = `${title} · ${summary} [fixture-page-${index + 1}-shot-${offset + 1}]`;
    panel.text = [{ kind: "caption", speaker: null, text: ["灯火照出脚下的路。", summary, "他们顺着线索向前。", "风声里只留下一点潮响。 "][offset].trim() }];
  });
  value.panels[1].text.unshift({ kind: "dialogue", speaker, text: speech });
  return chatCompletion(JSON.stringify(value));
}

// Insert a small static JPEG comment so acceptance can distinguish every reference,
// original and candidate without using real generation/real fixtures from a user.
export function taggedJPEG(jpeg, tag) {
  const text = Buffer.from(`LOCAL QA ${tag}`, "ascii");
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xfe, 0, text.length + 2]), text, jpeg.subarray(2)]);
}

const FIXTURE_CDN = "https://cdn-fixture.example.test/fixture.jpg?variant=local";
export function longScenario(JPEG) {
  const calls = [];
  let number = 0;
  let action = "";
  const image = (tag) => Response.json({ data: [{ b64_json: taggedJPEG(JPEG, tag).toString("base64") }] });
  return {
    async control(request) {
      if (request.method === "GET") return Response.json({ calls });
      const { next } = await request.json();
      if (!["reject", "download-failure", "hold", "clear"].includes(next)) return new Response(null, { status: 400 });
      action = next === "clear" ? "" : next;
      return new Response(null, { status: 204 });
    },
    async text(call) {
      const { messages } = JSON.parse(call.body);
      const fields = JSON.parse(messages[1].content);
      calls.push({ target: "text", action: messages[0].content.includes("ONE selected scene segment") ? "outline" : "plan",
        // Safe hashes only; never serialize prompt bodies/headers or image credentials.
        novel: sha(fields.novel), previous: sha(fields.previous ?? ""), sourceLength: [...fields.novel].length });
      return longCompletion(call);
    },
    provider({ body }) {
      const { prompt, ...fields } = JSON.parse(body);
      const reference = prompt.startsWith("Draw a single character reference lineup");
      calls.push({ target: reference ? "reference" : "generation", fields: ["prompt", ...Object.keys(fields)].sort(),
        shot: prompt.match(/fixture-page-\d+-shot-\d+/u)?.[0] });
      return image(`${reference ? "reference" : "generation"}-${++number}`);
    },
    async edits({ parts }) {
      const files = parts.filter(({ bytes }) => bytes);
      const prompt = parts.find(({ field }) => field === "prompt")?.value ?? "";
      const next = action;
      action = "";
      calls.push({ target: "edits", fields: parts.map(({ field }) => field).sort(), files: files.map(({ field }) => field),
        digest: files[0] ? sha(files[0].bytes) : "", shot: prompt.match(/fixture-page-\d+-shot-\d+/u)?.[0], next });
      if (next === "reject") return new Response(null, { status: 422 });
      if (next === "download-failure") return Response.json({ data: [{ url: FIXTURE_CDN }] });
      if (next === "hold") await sleep(2500);
      return image(`edits-${++number}`);
    },
    cdn() {
      calls.push({ target: "cdn" });
      return new Response(null, { status: 502 });
    },
  };
}
