# Fooocus · Cloudflare Workers 版

这是独立于仓库根目录 Python 版的工作台。从 `cloudflare/` 部署：Worker Static Assets 提供中文网页，Worker 将生图请求转发到**你自己的 OpenAI Images 兼容服务**。不需要 Python、容器、GPU 或 Workers AI；不内置任何模型、服务商或 API 地址。

独立页面 `/comic/` 把一段小说规划成一页漫画：文本模型生成分镜、角色外观和对白，生图模型逐格绘制，浏览器负责排版并导出带字 PNG。两个上游都通过 OpenAI 兼容接口配置。

## 本地验证（不调用真实上游）

需要 Node.js **22.12+** 和 npm。从解压目录运行：

```sh
cd cloudflare
npm ci
npm test
npm run build
npm run preview:fixture
```

`build` 仅执行 Wrangler dry-run，产物在 `dist/`，不会部署。预览使用 Miniflare/workerd、本地资产及不接通外网的测试上游。在 `http://127.0.0.1:8787` 打开工作台（结束时按 Ctrl+C）。测试用生图令牌为 `local-preview-generation-token-not-a-secret`，管理员令牌为 `local-preview-admin-token-not-a-secret`。返回的 JPEG 明确标记 **LOCAL TEST FIXTURE - NOT AI GENERATED**，它只用于验证路径和预览下载，不代表真实生图。不要在部署中使用这些令牌。

漫画自检：从首页点「小说转漫画」，粘贴 [`test/fixtures/comic.mjs`](test/fixtures/comic.mjs) 中的 `NOVEL` 示例，选择「黑白网点漫画」或「法比清线漫画」，填上述测试生图令牌并提交。预览启动了模拟参考图模式：应看到 1 张参考图的生成状态和 4 格漫画，其中第 4 格没有角色，走普通生图和模拟结果域名取图。打开「查看分镜文字稿」，检查分镜顺序、中文对白、旁白和整页 PNG 下载；可在手机宽度重复。测试覆盖提示词与参考图模式、单格重试、限流、篡改凭证、不可用上游与旧接口。仅验证本地流程和参数，不评估真实模型画风或角色一致性。

## 部署到 Cloudflare Workers

仅在有权使用 Cloudflare 账号和上游 API 的情况下执行本节。第一次部署不需要预先创建同名 Worker；Wrangler 会使用 `wrangler.json` 中的 `name`。若该名称已被占用，先确认不会覆盖已有服务，或改用新名称。

1. 在 `cloudflare/wrangler.json` 的顶层加入 `vars`。例子使用占位域名；替换为你自己的 **API 根地址**，不是网页首页或完整生图端点。

   ```json
   "vars": {
     "OPENAI_BASE_URL": "https://api.example.com/custom/v1",
     "OPENAI_IMAGE_MODEL": "your-image-model"
   }
   ```

   以上例子会转发到 `https://api.example.com/custom/v1/images/generations`。Worker 仅追加 `/images/generations`，**不会**自动追加或删除 `/v1`，不会访问重定向目标。地址须为可信公网 HTTPS 域名、默认 HTTPS 端口，不含账号密码、查询参数或片段。网关路径前缀可以保留。上游密钥不要放在 URL 或 `vars` 中。

   | 变量 | 用途 |
   | --- | --- |
   | `OPENAI_BASE_URL` | 必填，上游 HTTPS API 根地址。 |
   | `OPENAI_IMAGE_MODEL` | 可选，部署默认模型。1–200 个非空白可打印 ASCII 字符；上游需要 `model` 时请设置。直接 API 调用显式传 `model` 时保持调用值。默认模型名可在网页公开显示；不要填凭据。 |
   | `FOOOCUS_IMAGE_RESPONSE_FORMAT` | 可选，影响工作台 `/generate` 和漫画生图。上游支持时可设 `b64_json`；返回 URL 时可设 `url`。未设置就不发送此参数，避免不支持它的上游拒绝请求。 |
   | `FOOOCUS_RESULT_HOSTS` | 可选，影响工作台 `/generate` 和漫画取图。逗号分隔的可信公网 HTTPS 结果域名，例如 `images.example.com,assets.example.com`；精确匹配，不可用通配符或写协议、路径。上游只返回 URL 时必填；如直接返回 `b64_json`，不需要此项。 |
   | `FOOOCUS_IMAGE_TIMEOUT` | 可选，默认 `120` 秒，范围 `(0, 600]` 秒。每次生图请求与其结果取图共用此超时，不重试。 |

2. 通过 **Cloudflare Secrets** 配置下面三个值。可用密码管理器生成两条不同的随机令牌（例如各取 32 随机字节并编码成十六进制）。访问令牌只允许 `A–Z`、`a–z`、`0–9`、`_`、`-`，长度 32–256，不得与另一个访问令牌或任何上游 API 密钥相同。

   | Secret | 谁可持有 | 用途 |
   | --- | --- | --- |
   | `OPENAI_API_KEY` | 部署者和 Worker | Worker 发给你配置的上游的 Bearer；不要输入网页或提供给调用者。 |
   | `FOOOCUS_GENERATION_TOKEN` | 获准生图的用户 | 填入「生图访问令牌」，或用作 `/v1/images/generations` 的 Bearer。它不是上游密钥。 |
   | `FOOOCUS_ADMIN_TOKEN` | 运维管理员 | 解锁只读状态，不具备生图授权。页面不显示上游地址或密钥，不能改环境配置。 |

3. 用密码管理器或 CI 在**仓库外**准备权限 `0600` 的 JSON 文件，键分别是上述 Secret 名；如果启用漫画，按下节另加 `TEXT_MODEL_API_KEY`。不要把值写在命令行、日志、截图、压缩包或版本库。执行：

   ```sh
   # 首次使用 Wrangler 时先授权；自动化可用适当范围的 Cloudflare API Token
   npx wrangler login
   npx wrangler deploy --secrets-file "$HOME/.config/fooocus-cloudflare/secrets.json"
   ```

   部署后按安全策略移除本地明文文件或由密钥管理系统保管。打开 Wrangler 打印的 HTTPS 地址，或配置现有站点的自定义域名。若使用 Cloudflare 的 Git 构建，根目录设为 `cloudflare`；首次部署的三项 Secret 仍必须注入。后续修改 `vars` 后重新部署。不要通过生产日志或浏览器传递任何部署 Secret。

### 可选：启用 `/comic/`

在现有 `vars` 内另设 `TEXT_MODEL_BASE_URL`（例如 `https://text.example.com/custom/v1`）和 `TEXT_MODEL_NAME`，并把 **`TEXT_MODEL_API_KEY`** 作为 Cloudflare Secret 注入。不要把这个密钥填入页面；漫画与工作台共用 `FOOOCUS_GENERATION_TOKEN`。不配文本模型时漫画页会提示未启用，工作台和兼容 API 不受影响。

| 变量 | 用途 |
| --- | --- |
| `TEXT_MODEL_BASE_URL` | 漫画必填。可信公网 HTTPS API 根地址，Worker 只追加 `/chat/completions`，不改动 `/v1` 或网关前缀；不接受完整端点、重定向或 URL 凭据。 |
| `TEXT_MODEL_NAME` | 漫画必填。支持非流式 Chat Completions 和结构化 JSON 文本输出的模型名。发送 `model` 与 `messages`，读取单条 `choices[0].message.content`；不要求服务商实现专用 JSON 模式。 |
| `TEXT_MODEL_API_KEY` | 漫画必填，**Secret**。只发给配置的文本模型端点。 |
| `FOOOCUS_TEXT_TIMEOUT` | 可选，默认 `45` 秒，范围 `(0, 120]` 秒。 |
| `FOOOCUS_COMIC_REFERENCE_MODE` | `off`（默认）只用提示词；`edits` 先生成角色参考图，再用它为有角色的分镜调用编辑接口。 |
| `FOOOCUS_COMIC_IMAGE_SIZE` | 可选，只影响漫画。支持 `1024x1024`、`1536x1024`、`1024x1536`；未设置则不发送 `size`，由模型决定。 |

漫画生图继续使用 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_IMAGE_MODEL` 和上面的图像格式、域名、超时设置。`edits` 模式要求同一服务和模型同时支持 `/images/generations` 和 `/images/edits`：后者为 `multipart/form-data`，包含一个 `image` 文件、`prompt`、`n=1` 及已配置的 `model`、`size`、`response_format`。只支持 `image[]`、文件 ID 或 JSON URL 等其他上传约定的网关不直接兼容；请用 `off` 或更换上游。参考图或编辑失败不会静默切换模式。仅有场景、没有角色的分镜仍走普通生图。

### 漫画工作流和边界

- `/comic/` 输入 20–1800 个 Unicode 字符（包括标点），每页 3–5 格，最多 6 位角色。文本模型建立固定角色档案，安排宽格或并排常规格，每格最多 3 条对白或旁白。浏览器把字排在对应画格下方，提供分镜文字稿；不依赖生图模型正确书写中文。可下载完整 PNG，也可下载含占位的未完成校样。
- 每次请求只规划一页、绘制一张角色参考图或绘制一格。当前页面串行发出请求；一次完整流程至多 1 次文本规划 + 5 次分格生图，参考图模式有角色时额外 1 次生图。失败只手动重试，已成功的画格仍保留。重试沿用原分镜、画风、角色档案和参考图；分镜凭证有效期两小时，刷新或离开页面后没有草稿恢复。
- 漫画的写请求需同源标记及生图 Bearer；浏览器不能选择上游、覆盖提示词或上传自己的参考图。上游结果仅接受单张 PNG、JPEG、WebP，单张 ≤ 8 MiB、单边 ≤ 8192 px 且总像素 ≤ 16,777,216；取图不向结果域名发送密钥或转发 URL 给浏览器。页面不把令牌、小说或作品写入浏览器持久存储；Worker 不记录原文，但小说会发给你配置的文本上游，角色与画面描述及必要的参考图会发给生图上游。请确认服务商的数据与费用条款，不提交敏感材料。
- 固定提示词和参考图可以引导人物一致性，不保证完全一致；模型也可能误读剧情。自验真实效果时先核对上游费用，再在自己的部署上用简短片段生成一页，检查分镜、角色、对白和导出。如上游只支持文生图，保留默认 `off`。

### 内置画风与参考资料

默认「自动」由文本模型选一种通用画风并贯穿整页。以下预设只影响轮廓、配色、质感和镜头安排，不应改写剧情或对白；同一个画风约束用于规划、参考图和每次分格生图或重试。提示词为原创概括，不附样图、不仿指定艺术家或作品，运行时不读取下列网页。

| 画风 | 视觉提示 | 公开参考资料 |
| --- | --- | --- |
| 黑白网点漫画 | 黑墨轮廓、不同密度的网点灰阶 | [Clip Studio：网点基础](https://tips.clip-studio.com/en-us/articles/564) |
| 竖屏彩色条漫 | 数字全彩、疏朗构图、纵向阅读分镜 | [Clip Studio：条漫制作](https://tips.clip-studio.com/en-us/articles/4001)、[数字漫画指南](https://www.clipstudio.net/en/comics-manga/) |
| 法比清线漫画 | 均匀轮廓、平涂色块、少阴影 | [Lambiek：清线风格](https://www.lambiek.net/artists/h/herge.htm)、[IndexStyle：Ligne Claire](https://indexstyle.org/styles/ligne-claire) |
| 复古彩点印刷 | 粗黑轮廓、可见彩色印点、暖纸底 | [MoMA：Ben-Day dots](https://www.moma.org/collection/terms/ben-day-dots) |
| 黑色电影光影 | 低调黑白光、大块实影、剪影 | [BFI：黑色电影案例](https://www.bfi.org.uk/lists/10-great-american-film-noirs) |
| 淡墨晕染 | 浓淡墨色、湿润软边、大面积留白 | [东京国立博物馆：松林图屏风](https://www.tnm.jp/modules/r_collection/index.php?controller=dtl&colid=A10471&lang=en) |
| 木刻凸版 | 实墨块面、粗粝边缘、露白刀痕 | [Tate：Woodcut](https://www.tate.org.uk/art/art-terms/w/woodcut) |

## 接口和结果

- 工作台 `/`：窄屏单列，可折叠管理区；宽屏并排展示创作与结果。工作台的令牌和图像不写入浏览器存储；离开页面时清理。折叠只改变显示，不丢弃未提交的输入；在共享设备上使用后请点「锁定设置」或离开页面。
- `POST /v1/images/generations`：`Authorization: Bearer <生图访问令牌>` 加 `Content-Type: application/json`。请求上限 64 KiB，必须有非空 `prompt`，其余字段由上游决定（如 `n`、`size`、`quality`、`output_format`）。成功时保留上游的 `data[].url`、`data[].b64_json` 及其他响应字段，JSON 响应上限 24 MiB。**此路径不会去下载结果 URL**；客户端如需打开 URL，应自行信任该域名并注意 URL 可能含短期签名。
- `POST /generate`：网页表单入口，使用同源请求及标记头 `X-Fooocus-Request: 1`。每次请求 `n: 1`，尺寸可留给上游。若上游同时提供 Base64 和 URL，优先 Base64。否则 Worker 仅从上述列表中的精确 HTTPS 域名取图，不附带任一 Bearer、不跟随跳转、不让浏览器直接访问结果域名。支持 PNG、JPEG 和 WebP；每张尺寸不超过 8192 × 8192 且像素总数不超过 16,777,216；一次最多显示 4 张，所有原始图像合计 ≤ 8 MiB（单张也 ≤ 8 MiB）。
- `GET /api/settings`：公开默认模型及工作台的编辑能力。有效管理员 Bearer 才能查看密钥是否已配置，**不是**上游可用性的探针。网页无配置写入口。API 不开放跨源浏览器调用；需要调用时走同源或从服务端调用。
- 工作台和兼容 API 仅支持同步文生图，不支持流式/分片预览；`/v1/images/edits` 不开放。漫画的可选编辑仅在其受限流程内使用。上游错误转为稳定的安全提示，不回传原始错误体。`401` 检查访问令牌，`503` 检查部署配置，`429` 检查 Worker 限流或上游额度，`502/504` 检查上游路径、鉴权、输出格式、结果域名和超时。

### 部署后：自己验证一次真实生图

先在自己的 HTTPS 地址打开工作台。确认不填或填错生图令牌无法生成；用管理员令牌读取状态，再点击「锁定设置」。确认上游额度和本次费用之后，才用真实生图令牌提交一个普通提示词，验证预览和下载。若需验证兼容 API，可在受信任的 Bash 终端执行下面的**一次**请求：

```bash
site='https://your-worker.example.com' # 换成你实际部署的 HTTPS 地址
read -rs -p '生图访问令牌: ' generation_token; printf '\n'
curl --fail --silent --show-error --max-time 130 \
  --header @<(printf 'Authorization: Bearer %s\n' "$generation_token") \
  --header 'Content-Type: application/json' \
  --data '{"prompt":"一张安静海岸线的水彩画","n":1}' \
  "$site/v1/images/generations" | node --input-type=module -e '
    let text = "";
    for await (const chunk of process.stdin) text += chunk;
    try {
      const { data } = JSON.parse(text);
      if (!Array.isArray(data) || !data.length) throw Error();
      console.log("响应图像数:", data.length, "类型:", data.map(x => x.b64_json ? "Base64" : "URL").join(", "));
    } catch { console.error("未得到兼容的生图结果"); process.exitCode = 1; }
  '
unset generation_token
```

代码不打印图像正文、签名 URL 或令牌。上游要求指定模型时应已设置 `OPENAI_IMAGE_MODEL`，或在 JSON 中指定 `model`。自订超时时相应调整命令的 `--max-time`。不要对失败请求自动重试；上游可能已经开始计费。

## 配额、费用和维护

- 静态页面由 Workers Static Assets 提供；API 有 Worker 请求量、CPU、内存和子请求限制，和上游生成费用分开计算。大图或多图可能触及 Workers 内存或 CPU 上限。部署前按实际流量核对 [Workers 定价](https://developers.cloudflare.com/workers/platform/pricing/) 和 [平台限制](https://developers.cloudflare.com/workers/platform/limits/)；本地通过不保证免费套餐能处理所有请求。
- Wrangler 内置限流绑定默认按 Cloudflare 位置约束已授权请求：工作台、兼容 API、漫画分格和参考图共用 6 次生图/60 秒，漫画文本规划另有 3 次/60 秒。重试也计入相应额度。它不是全局计数、按用户的配额或账单上限。限制不可用时不进行上游调用；同账号额外部署如需隔离计数，应使用不同的限流 `namespace_id`。给上游密钥单独设额度/预算、限制权限，不公开共享生图令牌。
- 更换 Secret 可在控制台的 **Settings → Variables and Secrets** 操作，也可用 `npx wrangler secret put <名称>` 在终端交互更新（会部署新版本）。更新访问令牌后通知使用者；更换上游密钥后验证，再撤销旧密钥。需要回滚时在 **Deployments** 选择已知可用的版本，先确认不会恢复已泄露的令牌或上游密钥。参阅 [Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 和 [部署版本管理](https://developers.cloudflare.com/workers/versions-and-deployments/)。

许可证见项目的 `LICENSE`。Python 版、存档和部署方式不受本目录影响。
