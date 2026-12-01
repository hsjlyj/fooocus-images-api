# Fooocus · Cloudflare Workers 版

这是独立于仓库根目录 Python 版的工作台。从 `cloudflare/` 部署：Worker Static Assets 提供中文网页，Worker 将生图请求转发到**你自己的 OpenAI Images 兼容服务**。不需要 Python、容器、GPU 或 Workers AI；不内置任何模型、服务商或 API 地址。

首页恢复了原版 Fooocus 预设和静态风格模板中与兼容接口相符的部分。独立页面 `/comic/` 把小说原文（可附前情）规划成可编辑的整页校样；手动确认后才绘图，浏览器负责对白排版并导出 PNG。文本和图像上游分开配置。

从 `/comic/` 点「长篇作品」进入 `/comic/works/`。长篇作品独立保存，单页漫画无需迁移。

## 本地验证（不调用真实上游）

需要 Node.js **22.12+** 和 npm。从解压目录运行：

```sh
cd cloudflare
npm ci
npm test
npm run build
npm run preview:fixture
```

`build` 仅执行 Wrangler dry-run，产物在 `dist/`，不会部署。预览使用 Miniflare/workerd、本地资产及不接通外网的测试上游。在 `http://127.0.0.1:8787` 打开工作台。测试用生图令牌为 `local-preview-generation-token-not-a-secret`，管理员令牌为 `local-preview-admin-token-not-a-secret`。默认返回的 JPEG 标记了 **LOCAL TEST FIXTURE - NOT AI GENERATED**；所有预览图都是测试素材。不要在部署中使用这些令牌。

首页自检：输入提示词，切换 `sai` 或 `realistic`，再搜索并叠加单独风格。核对「实际发送内容」和尺寸，确认清除选择后原文仍在、请求恢复为普通文生图；提交并下载测试图。

漫画自检：从首页点「小说转漫画」，粘贴 [`test/fixtures/comic.mjs`](test/fixtures/comic.mjs) 的 `NOVEL` 和可选 `PREVIOUS`，选画风，填上述测试令牌。生成分镜后先检查并编辑四格占位校样，再点「确认分镜」。分别点击「绘制参考图」「确认参考图」和「绘制本页待画分格」，其中确认步骤不调用模型。前三格使用模拟单图编辑，第 4 格无人，用普通生图。检查放大读序、浏览器内修改对白、单格重画和 PNG 下载。可使用 `SILENT_NOVEL` 或 `FIVE_PANEL_NOVEL` 验证不同页型，也可加 `--prompt-only` 启动仅提示词的预览。`--audit-flow` 只输出请求类别、字段名、大小及哈希；`--reject-edit-at=4` 模拟第 4 次编辑不受支持（四格示例首次重画有角色的格子）。仅验证本地流程和参数，不评估真实模型画风、剧情理解或角色一致性。

大图自检：改用 `npm run preview:fixture -- --large-results`。首页保留「模型默认尺寸」提交，预览应显示 9 MiB 测试 PNG；漫画重复以上流程，参考图仍是小 JPEG，画格为同一份 9 MiB PNG（走 Base64 和结果 URL 两条路径）。在窄屏与桌面视口都检查画格实际显示及下载的 `comic-page.png`。预览保留生图限流；同一轮可以测一次首页与一次四格漫画（含参考图），下一轮请另启本地预览或等待限流窗口结束。这里的浏览器自检不代表线上手机已完成导出。

长篇自检：另启 `npm run preview:fixture -- --long-work`（默认端口 8787；可加 `--port=8878`），打开 `/comic/works/`，导入 [`test/fixtures/long-work.txt`](test/fixtures/long-work.txt)，选择固定画风并使用上述测试令牌。样本有两章，每章三个场景和三页。核对第二章必须等第一章交接确认；修改交接草稿后，第二章仍只使用已确认的旧版本。规划六页后绑定小满、阿潮的造型；确认小满单人图和两人群像图，再逐格绘制。每页第 1、3 格共用单人图，第 2 格共用群像图，第 4 格为空镜。重画后先查看候选，确认替换前导出应仍使用旧图。下载工程 ZIP 后重载、恢复并继续绘制；检查未完成与完成的章节分别导出草稿或正式 PNG ZIP/CBZ。缩小到 320 或 390 px 检查选页、读稿和逐格放大。

仅在本地 `--long-work` 模式：`GET /api/_local-fixture/long` 可核对请求类别、原文/前情哈希与参考图文件哈希，不输出原文或凭据。同路径 `POST {"next":"hold"}` 延迟下一次编辑（用于在请求发送后重载），`reject` 模拟拒绝，`download-failure` 模拟结果图下载失败。`POST /api/_local-fixture/clock` 发送 `{"ms":7201000}` 可快进测试时钟。此预览的较高限流和模拟接口不进入部署产物。

## 首页：预设与单独风格

- **预设**：`default`、`anime`、`realistic`、`sai`、`lcm`、`lightning`、`playground_v2.5`、`pony_v6`。带入原版的可用静态风格和对应尺寸；`1152*896` 映射为 `1536x1024`，`896*1152` 映射为 `1024x1536`（保留方向，不保留精确比例），`1024*1024` 映射为 `1024x1024`。手选尺寸优先；无手选尺寸且不选预设时不发送 `size`。
- **单独风格**：可搜索、组合 277 个原版静态风格。按预设风格在前、手选顺序在后去重；每个正向模板独立代入用户第一条非空行，其余行只追加一次。默认不拼入负向文本；可选把原版负向模板及预设负向内容作为「避免事项」追加到 `prompt`，并非独立负向参数，效果取决于上游。页面保留输入原文，显示实际将发出的 `prompt` 和 `size`；清除预设和风格不删原文。完全不选与原有兼容文生图请求相同。
- **不切换模型**：所有选择仍发给部署配置的同一上游和模型。`lcm` / `lightning` 不改变网关的推理速度；`playground_v2.5` 只带入方形尺寸。原版扩写 `Fooocus V2`、随机风格、模型/Refiner、LoRA、采样器、步数、CFG、VAE 等本地推理功能不模拟，也不附样图。
- 静态模板和预设字段来自 Fooocus 源码提交 `ae05379cc97bc4361ec8b4ec90193dab21be763f` 的 `sdxl_styles/*.json` 和 `presets/*.json`。来源记录在 `public/static/studio-catalog.js`，同附 [GPL v3 许可证](public/static/studio-fooocus-license.txt)。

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
   | `FOOOCUS_RESULT_HOSTS` | 可选，影响工作台 `/generate` 和漫画取图。逗号分隔的可信公网 HTTPS 结果域名，例如 `images.example.com,assets.example.com`；精确匹配，不可用通配符或写协议、端口、路径。默认名单为空；即使没设置 `FOOOCUS_IMAGE_RESPONSE_FORMAT`，上游返回 URL 时也须配置名单。不从上游或客户端动态信任主机。 |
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

### 重新部署已有站点（含 `comic.zdc.mom`）

1. **核对部署来源和目标。** 使用包含本次修复的提交或对应源码 ZIP，核对目标 Worker 的 `name`、环境（如 `--env`）、自定义域名和限流绑定。通用模板的名称不一定是现有 Worker 的名称；别把修复部署到一个不接收站点流量的新目标。若用 Wrangler 管理自定义域名，按目标配置核对 `routes`，不要用模板覆盖现有域名绑定。若从 GitHub 集成更新，先将修复提交同步到实际部署分支，再选该分支从 `cloudflare` 构建；仍从不含修复的旧 `master` 构建会丢失这些源码修复。此源码包不会自动推送或更新站点。
2. **保留确切的非敏感配置。** 按生产目标核对下面的变量名与现有值；新站点不要照抄旧站的信任名单。保留 `OPENAI_BASE_URL`、`OPENAI_IMAGE_MODEL`、`FOOOCUS_IMAGE_RESPONSE_FORMAT`、`FOOOCUS_IMAGE_TIMEOUT`、`FOOOCUS_RESULT_HOSTS`；启用漫画还要核对 `TEXT_MODEL_BASE_URL`、`TEXT_MODEL_NAME`、`FOOOCUS_TEXT_TIMEOUT`、`FOOOCUS_COMIC_REFERENCE_MODE`、`FOOOCUS_COMIC_IMAGE_SIZE`。没有设置的可选项可继续留空。若使用 Wrangler 作为配置来源，写入本次目标的 `vars`（命名环境用自己的 `env.<name>.vars`，不继承顶层 `vars`）。Wrangler 默认以部署配置覆盖控制台普通变量，遗漏的控制台变量可能被清除；若由控制台管理未列入文件的变量，可在 Wrangler 顶层设 `"keep_vars": true`，但不要让文件与控制台各维护一个互相冲突的值：部署明确传入的同名 `vars` 仍会应用。参阅 [Wrangler 配置优先级](https://developers.cloudflare.com/workers/wrangler/configuration/#source-of-truth)。
3. **当前站点的必要配置。** `comic.zdc.mom` 至少需要在有效的 `FOOOCUS_RESULT_HOSTS` 中显式保留 `api.image2pro.top`，例如 `"FOOOCUS_RESULT_HOSTS": "api.image2pro.top"`；只保留另行确认过的其他精确主机。漫画分镜使用 `"FOOOCUS_TEXT_TIMEOUT": "90"`，也可以移除旧覆盖后使用 90 秒应用默认值。若有效环境仍显式设置 `45`，应用仍在 45 秒截止；改源码默认值不会覆盖那项部署配置。这些都是普通变量，不是 Secret。
4. **保留 Secrets，不导出值。** 在相同目标 Worker/环境保留 `OPENAI_API_KEY`、`FOOOCUS_GENERATION_TOKEN`、`FOOOCUS_ADMIN_TOKEN`，漫画还需要 `TEXT_MODEL_API_KEY`。普通 Wrangler 部署默认保留该目标的 Secrets；切换目标不会自动带过去。新建目标或确需补充/轮换时从授权的 Secret 管理渠道注入，不能把值写入 `vars`、源码包、提交或日志。采用 `secrets.required` 管理漫画专用部署时可把 `TEXT_MODEL_API_KEY` 也加入该环境的必需清单；通用配置保留漫画可选。

### 可选：启用漫画（`/comic/` 与 `/comic/works/`）

在现有 `vars` 内另设 `TEXT_MODEL_BASE_URL`（例如 `https://text.example.com/custom/v1`）和 `TEXT_MODEL_NAME`，并把 **`TEXT_MODEL_API_KEY`** 作为 Cloudflare Secret 注入。不要把这个密钥填入页面；漫画与工作台共用 `FOOOCUS_GENERATION_TOKEN`。不配文本模型时漫画页会提示未启用，工作台和兼容 API 不受影响。

| 变量 | 用途 |
| --- | --- |
| `TEXT_MODEL_BASE_URL` | 漫画必填。可信公网 HTTPS API 根地址，Worker 只追加 `/chat/completions`，不改动 `/v1` 或网关前缀；不接受完整端点、重定向或 URL 凭据。 |
| `TEXT_MODEL_NAME` | 漫画必填。支持非流式 Chat Completions 和结构化 JSON 文本输出的模型名。发送 `model` 与 `messages`，读取单条 `choices[0].message.content`；不要求服务商实现专用 JSON 模式。 |
| `TEXT_MODEL_API_KEY` | 漫画必填，**Secret**。只发给配置的文本模型端点。 |
| `FOOOCUS_TEXT_TIMEOUT` | 可选，默认 `90` 秒，范围 `(0, 120]` 秒。有效部署值优先于应用默认值。分镜超时返回 `504`，不自动重试；超时本身不是密钥错误的证据。 |
| `FOOOCUS_COMIC_REFERENCE_MODE` | `off`（默认）只用提示词；确认网关和指定模型支持单图编辑时设 `edits`。启用后仍需用户明确绘制并确认角色参考图。 |
| `FOOOCUS_COMIC_IMAGE_SIZE` | 可选，只影响漫画。支持 `1024x1024`、`1536x1024`、`1024x1536`；未设置则不发送 `size`，由模型决定。 |

漫画生图继续使用 `OPENAI_BASE_URL`、`OPENAI_API_KEY`、`OPENAI_IMAGE_MODEL` 和上面的图像格式、域名、超时设置。`edits` 模式要求同一服务和模型同时支持 `/images/generations` 和 `/images/edits`：后者为 `multipart/form-data`，包含一个 `image` 文件、`prompt`、`n=1` 及已配置的 `model`、`size`、`response_format`。只支持 `image[]`、文件 ID 或 JSON URL 等其他上传约定的网关不直接兼容；请用 `off` 或更换上游。参考图或编辑失败不会静默切换模式。仅有场景、没有角色的分镜仍走普通生图。

### 单页漫画（`/comic/`）工作流和边界

- `/comic/` 输入 20–1800 个 Unicode 字符（包括标点），可另附最多 1800 字符的前情。每页 3–5 格，最多 6 位角色。分镜列出情节、角色造型和站位、画面、对白/旁白；模型所写对白须由格内角色说出并逐字摘自所给原文。有意的静默格不强塞对白。文本模型仍可能误读剧情或错配说话人，确认前须核对并可直接编辑。
- **先编稿，后绘图**：先看占位校样，确认修改后的分镜；`edits` 模式有角色时，再手动绘制、预览并确认一张角色参考图，然后单独触发分格绘制。两次确认都是有签名的校验步骤，不请求上游。每个含角色的画格（包括手动重画）使用同一张已确认参考图的原始字节；不能另传任意参考图。参考图只用于引导，不能保证角色不串脸。
- **排版与导出**：从左到右、从上到下；触摸画格或用「放大」检查。浏览器把旁白框、有说话人标记的气泡与尾巴合成到画面；可调字框位置、宽度、角色标记和保护区。改字和排版不重新调用模型；碰撞或空间不足时保留完整文字并提示落到格底。修改绘图输入则需重新确认分镜，受影响插图及关联的参考图凭证失效。预览和 PNG 共用排版；未画全或仍有排版警告时导出「草稿 · 校样」。
- **限次与保留**：一次完整流程至多 1 次文本规划、5 次分格生图，启用参考图且有角色时额外 1 次参考图生图。失败只手动重试；分格失败不清掉此前成功的插图，不自动降级。允许在分镜凭证两小时有效期内重新确认和手动重画。离开页面后无草稿恢复。
- 写请求需要同源标记及生图 Bearer。成品画格单张 ≤ 16 MiB，参考图生成及回传均 ≤ 8 MiB。仅接受 PNG、JPEG、WebP，单边 ≤ 8192 px、总像素 ≤ 16,777,216。取图不向结果域名发送密钥，不将结果 URL 转发给浏览器。不持久化令牌、原文或作品；原文及前情会发给配置的文本上游，角色/画面描述和必要的参考图会发给生图上游。提交前自行核对服务商的数据与费用条款。只支持文生图的上游请保留默认 `off`。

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

## 长篇作品：分章、续做与导出

1. **导入并核对范围。** 在书库选择 UTF-8 TXT 与作品画风。支持常见的中文章名和 `Chapter` 标题，也可关闭识别，或在「章节大纲」修改尚未制作的边界。无章名的长正文按段落和长度分成有序场景；可手动拆分。页面保留原文范围（按 Unicode 字符计），可以拆出多页或在同一段新增空白页；确认后不把旧制作记录移绑到新原文。
2. **顺序编审。** 逐个场景生成或手写摘要，核对本章大纲，再编辑并确认章末交接（时地、人物已知事实、道具、线索、造型）。下一章读取紧邻上一章已确认的交接，不读取未确认草稿。每页分镜请求只发送本页选段、本场景已确认摘要和适用的已确认交接；不会上传整部小说。核对原文、镜头、说话人和造型后再点「确认绘图输入」。编辑、预览与审核不调用绘图模型。
3. **绑定角色并逐格绘制。** 在「角色」建立可跨章复用的角色和造型版本，再绑定各页的角色卡。`edits` 模式下，含角色的格必须有相同角色及造型组合的已确认原图。先生成、核对和确认单人或群像参考；不会用邻格插图顶替，也不会在参考缺失或失败时改为文生图。无人空镜仍走普通生图。每次点击只绘制该格。重画得到候选图，明确替换前旧图仍用于校样和导出；可丢弃候选。只改文字和排版不需要重画；改画面、造型或已审前情后按提示重新确认，旧图仍保留。
4. **本地续做。** IndexedDB 保存原文、编审状态、原画 Blob、候选图和尝试状态。访问令牌只在当前页面会话使用，不写入浏览器存储。应用已加载时，不需要令牌或模型服务即可本地查看、编辑、备份及导出。不同域名、浏览器配置或设备不会同步；隐私模式、清理站点数据、配额不足都可能影响保存。检查「已保存到本机」；失败时可下载当前工作稿的工程 ZIP，勿把下载当作本地保存成功。
5. **区分工程与读者包。** 「下载工程 ZIP」保留可编辑数据与原图；它不附带访问令牌、Bearer 头、可直接绘图的短票或上游返回的图片链接。工程包含原文与图片，请按私密文件保管，勿在正文或编辑字段中粘贴密钥。用书库的「恢复工程」导入本应用生成的工程 ZIP；同一作品须明确同意才会覆盖。章节 PNG ZIP/CBZ 只含按读序排列的合成图片，不可恢复编辑。每次处理一页的图像；未分镜页阻止打包，有缺图、旧图或未解决排版警告的页须按草稿检查。读稿时可点校样或「放大此格」，用左右键翻格、Esc 关闭。

- **期限与身份。** 作品保存的是最长 365 天的审核证明，不是绘图授权。每次绘图前，用原审核证明及对应的原始参考图，在当前访问令牌下换取两小时短票；续签不调用模型。站点域名、令牌或相关上游配置/密钥变化，或证明过期，可能需要重新规划和审核。旧图、原文和排版不会因此删除。
- **不自动重发。** 发送可能计费的请求前先保存发送状态。中断、超时或取图失败等不确定结果显示「结果不明，可能已计费」。恢复打开作品不会重放，重试须明确同意，可能再次计费。关页后没有后台任务；已收到的上游请求不一定能取消。
- **容量。** TXT ≤ 4 MB 且 ≤ 100 万 Unicode 字符；单场景及单页原文范围 ≤ 1800 字，已确认前情 ≤ 1800 字。每作品最多 1024 章、4096 场景和 4096 页；每页 3–5 格，最多 6 位角色。图像格式、大小与像素限制与单页漫画相同。工程使用受限的未压缩 ZIP（≤ 512 MiB、4096 个条目，元数据 ≤ 8 MiB）；图片多时先备份或分卷。应用容量上限不是浏览器可用配额保证。

## 接口和结果

- 工作台 `/`：窄屏单列，可折叠管理区；宽屏并排展示创作与结果。工作台的令牌和图像不写入浏览器存储；离开页面时清理。折叠只改变显示，不丢弃未提交的输入；在共享设备上使用后请点「锁定设置」或离开页面。
- `POST /v1/images/generations`：`Authorization: Bearer <生图访问令牌>` 加 `Content-Type: application/json`。请求上限 64 KiB，必须有非空 `prompt`，其余字段由上游决定（如 `n`、`size`、`quality`、`output_format`）。成功时保留上游的 `data[].url`、`data[].b64_json` 及其他响应字段，JSON 响应上限 24 MiB。**此路径不会去下载结果 URL**；客户端如需打开 URL，应自行信任该域名并注意 URL 可能含短期签名。
- `POST /generate`：网页表单入口，使用同源请求及标记头 `X-Fooocus-Request: 1`。每次请求 `n: 1`，尺寸可以留给上游，不改变文件上限。若上游同时提供 Base64 和 URL，优先 Base64。否则 Worker 仅从上述列表中的精确公网 HTTPS 域名取图，不附带任一 Bearer、不跟随跳转、不让浏览器直接访问结果域名。支持 PNG、JPEG 和 WebP；每边 ≤ 8192 px 且总像素 ≤ 16,777,216；一次最多显示 4 张，原始图像合计及单张均 ≤ 16 MiB。Base64/JSON 另有按二进制预算计算的有界读取，不能用编码后字节数替代解码上限。
- `GET /api/settings`：公开默认模型及工作台的编辑能力。有效管理员 Bearer 才能查看密钥是否已配置，**不是**上游可用性的探针。网页无配置写入口。API 不开放跨源浏览器调用；需要调用时走同源或从服务端调用。
- 工作台和兼容 API 仅支持同步文生图，不支持流式/分片预览；`/v1/images/edits` 不开放。漫画的可选编辑仅在其受限流程内使用。上游错误转为稳定的安全提示，不回传原始错误体。`401` 检查访问令牌，`503` 检查部署配置，`429` 检查 Worker 限流或上游额度，`502/504` 检查上游路径、鉴权、输出格式、结果域名和超时。
- `/generate` 错误 JSON 包含安全提示 `error` 和固定错误码 `code`；漫画仍为 `error.{message,type,param,code}`。`upstream_unavailable` / `upstream_timeout` 是生图 API 阶段出错；`image_download_failed` / `image_download_timeout` 是已取得允许的链接后取图失败（含下载不跟随的跳转）或超时。`untrusted_image_url` 表示链接未通过取图规则，`invalid_upstream_response` 表示没有可用的同步结果（只返回任务编号的 `202` 不是图片），`invalid_upstream_image` 表示返回的内容不是有效图像。页面显示安全摘要、HTTP 状态和请求编号；请求编号优先使用有效的 Cloudflare `Cf-Ray`（可按 Ray ID 查询边缘记录），否则显示 Worker 生成的 `X-Fooocus-Request-Id`。尚未收到响应的网络错误没有 HTTP 状态或编号。反馈时仅记录接口路径、时间、状态、错误码和编号，不分享原错误体、提示词、小说、签名链接、Base64 或凭据。
  Cloudflare 日志中的 `499` 表示客户端连接先断开，不说明是取消、离开页面还是网络中断，也不等同于上游失败。不要因此自动重试可能已经计费的请求。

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
- Wrangler 内置限流绑定默认按 Cloudflare 位置约束已授权请求：工作台、兼容 API、单页及长篇漫画的分格与参考图共用 6 次生图/60 秒；章纲与分镜规划共用 3 次文本请求/60 秒。重试也计入相应额度。它不是全局计数、按用户的配额或账单上限。限制不可用时不进行上游调用；同账号额外部署如需隔离计数，应使用不同的限流 `namespace_id`。给上游密钥单独设额度/预算、限制权限，不公开共享生图令牌。
- 更换 Secret 可在控制台的 **Settings → Variables and Secrets** 操作，也可用 `npx wrangler secret put <名称>` 在终端交互更新（会部署新版本）。更新访问令牌后通知使用者；更换上游密钥后验证，再撤销旧密钥。需要回滚时在 **Deployments** 选择已知可用的版本，先确认不会恢复已泄露的令牌或上游密钥。参阅 [Cloudflare Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 和 [部署版本管理](https://developers.cloudflare.com/workers/versions-and-deployments/)。

许可证见项目的 `LICENSE`。Python 版、存档和部署方式不受本目录影响。
