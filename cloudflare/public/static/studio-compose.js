// Static prompt composition adapted from Fooocus ae05379cc97bc4361ec8b4ec90193dab21be763f,
// modules/sdxl_styles.py:apply_style and modules/async_worker.py:process_prompt.
// GPL v3; see studio-fooocus-license.txt. The compatible API has one prompt,
// not separate SDXL conditioning workloads, so the ordered lines are joined as text.
import { presets, styles as catalog } from "./studio-catalog.js";

const styleByName = new Map(catalog.map((style) => [style.name, style]));
const presetByName = new Map(presets.map((preset) => [preset.name, preset]));
const lineBreak = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

export const promptLimit = 4000;

export function composeRequest({ prompt, size = "", preset = "", styles = [], includeNegative = false }) {
  const defaults = presetByName.get(preset);
  const requestedSize = size || defaults?.size || "";
  let text = prompt.trim();
  if (!text) return { prompt: "", size: requestedSize };

  const templates = [];
  for (const name of new Set([...(defaults?.default_styles ?? []), ...styles])) {
    const template = styleByName.get(name);
    if (template) templates.push(template);
  }

  if (templates.some((template) => template.prompt)) {
    // Substitute the first nonempty user line into each style independently;
    // do not nest templates or add the first line again when already included.
    // Keep user punctuation and internal spacing; do not run local prompt expansion.
    const [base, ...extra] = text.split(lineBreak).map((line) => line.trim()).filter(Boolean);
    if (!base) return { prompt: "", size: requestedSize };
    const positive = [];
    let usedBase = false;
    for (const { prompt: template } of templates) {
      if (!template) continue;
      usedBase ||= template.includes("{prompt}");
      positive.push(...template.replaceAll("{prompt}", () => base).split(lineBreak).filter(Boolean));
    }
    if (!usedBase) positive.unshift(base);
    text = [...positive, ...extra].join("\n");
  }

  if (includeNegative) {
    const negative = templates.map((template) => template.negative_prompt);
    negative.push(defaults?.default_prompt_negative);
    const instructions = negative.filter(Boolean).join("\n");
    if (instructions) text += `\n\n避免事项：\n${instructions}`;
  }
  // Match the Worker's outer trim and URLSearchParams' Unicode serialization.
  return { prompt: text.trim().toWellFormed(), size: requestedSize };
}
