const STYLES = [
  {
    id: "auto", name: "自动", description: "根据故事气氛搭配线条、配色和镜头，整页沿用同一种画风。",
  },
  {
    id: "manga-tone", name: "黑白网点漫画", description: "黑墨轮廓与白纸，以疏密不同的细网点区分灰阶和阴影。",
    prompt: "Black ink linework on white paper, black-and-white only, fine screentone dots of varied density, expressive close-ups with crisp silhouettes",
  },
  {
    id: "color-scroll", name: "竖屏彩色条漫", description: "数字全彩与轻柔阴影，突出清晰剪影和疏朗留白。",
    prompt: "Full-color digital comics, soft cel shading, clear focal silhouettes and generous breathing space; use the individual shot framing specified in the storyboard",
  },
  {
    id: "clear-line", name: "法比清线漫画", description: "匀细的清楚轮廓，整块平涂上色，避免排线和明显投影。",
    prompt: "Clean uniform contours, opaque flat colors inside each outline, no hatching or cast shadows, legible figures and sharply defined settings",
  },
  {
    id: "retro-print", name: "复古彩点印刷", description: "粗黑线搭配少量色墨，彩色印点清晰可见，纸底微暖。",
    prompt: "Bold ink outlines, limited colored inks with visible colored print dots, warm off-white paper and compact high-contrast compositions",
  },
  {
    id: "noir", name: "黑色电影光影", description: "用硬侧光切出少量亮部与大块深影，构图像黑白电影镜头。",
    prompt: "Low-key black-and-white cinematography, hard side light, solid deep shadows instead of dotted tones, silhouettes and strong foreground framing",
  },
  {
    id: "ink-wash", name: "淡墨晕染", description: "用浓淡墨色塑形，笔边晕开，留出大面积纸白。",
    prompt: "Layered diluted ink on paper, soft bleeding edges and restrained brush marks, gently graded monochrome, spacious negative space",
  },
  {
    id: "woodcut", name: "木刻凸版", description: "大片实墨、粗砺边缘与露白刀痕，保留木刻印痕的质感。",
    prompt: "Relief woodcut rendering, solid ink masses, irregular carved edges, pale gouge marks instead of shaded gradients, bold graphic silhouettes",
  },
];

// Browser controls receive labels only. All model instructions come from this built-in table.
export const comicStyleOptions = STYLES.map(({ id, name, description }) => ({ id, name, description }));
export const comicStyle = (id) => STYLES.find((preset) => preset.id === id);
