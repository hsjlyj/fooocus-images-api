# Fooocus — Images API

Fooocus 的纯 API 版本：输入提示词生成图片，或上传一张参考图进行编辑；在结果区预览和下载。推理只在配置的 Images API 执行。本项目不加载或下载模型，不需要 GPU、CUDA 或 PyTorch。原有的 SDXL 预设、LoRA、采样器、种子、局部遮罩、扩图/放大工作流和本地历史不再提供；API 失败时不回退到本地。

## 启动

需要 Python 3.11+。默认使用服务端环境配置；调用官方 Images API 需要密钥，可在启动时通过服务端环境或密钥管理器注入 `OPENAI_API_KEY`，也可启用下文的管理员设置。不要把密钥写进代码、Git 或命令历史。

```sh
python -m venv .venv
. .venv/bin/activate       # Windows PowerShell: .venv\Scripts\Activate.ps1
python -m pip install -r requirements_versions.txt
python launch.py
```

打开 <http://127.0.0.1:7865>。直接运行 `launch.py` 不会加载 `.env`。使用 Docker Compose 时，把 `.env.example` 复制为 `.env`，仅在本机编辑所需配置并限制其读取权限（POSIX 上用 `chmod 600 .env`），然后运行 `docker compose up --build`。Compose 默认只把端口发布到宿主机环回地址，不需要 GPU、权重挂载或特权容器。

提示词和参考图会发送给当前配置的服务商；下载由浏览器保存，本应用不维护服务端图库。

## 网页生图 API 设置（可选）

1. 在服务端配置 `FOOOCUS_ADMIN_TOKEN` 后重启，打开页面上的「生图 API 设置」。令牌没有默认值；未配置时只能查看当前模型及是否支持编辑，不能读取详细设置或保存。用密码管理器生成独立的高熵随机令牌（32–256 个可见 ASCII 字符，不含空白），不得复用 Images API 密钥或代理登录凭据。只在可信的本机页面或经 HTTPS 保护的可信站点输入令牌与密钥。
2. 输入协议模式、API 根地址、模型名称和该服务商的 API 密钥，并选择是否允许参考图编辑。网页仅接受公网 `https://` API 根地址和 443 端口（可省略）；例如 `https://api.openai.com/v1`。路径可包含字母、数字和 `._~-` 组成的普通路径段，不能用 `.`、`..`，也不要填 `/images/generations` 或 `/images/edits`，不能包含用户名、密码、查询参数或片段。仅向你信任的服务商发送密钥与图片。
3. **网页设置不会继承环境中的 API 密钥，即使地址和模式相同。** 只有规范化后的 API 根地址和模式都未变时，留空才能保留此前通过网页保存的密钥。切换地址或模式且原配置用了密钥时，须输入新目标的密钥，不能重填原密钥。OpenAI 模式和 `api.openai.com` 均要求密钥；其他兼容服务可在无需保留或替换密钥时留空。设置接口只返回是否已配置密钥，不返回密钥本身；页面不把令牌或密钥写入浏览器持久存储。
4. 保存会检查配置和目标地址（可能查询 DNS），**不会发出生图或编辑请求，不消耗生图额度**，也不验证密钥或模型能否实际使用。生成图片才会调用服务商，可能计费。

没有已保存的网页配置时使用环境配置；保存后即生效，重启或取消管理员令牌不会撤回已保存的覆盖。要恢复从环境取值，先停止应用，把 `settings.json` 安全移出状态目录，再启动。修改环境变量（如管理员令牌或访问来源）需重启进程；Compose 中修改 `.env` 后运行 `docker compose up -d --force-recreate` 以重新载入环境，而非仅重启容器。

网页配置保存在本地 `settings.json` 中，含未加密的 API 密钥。默认位于源码目录中的 `.fooocus-state/`；直接运行时可用 `FOOOCUS_STATE_DIR` 指定仓库和 Docker 构建上下文之外的绝对路径。使用当前运行用户拥有的本地 POSIX 文件系统（支持文件锁）；状态目录权限必须为 `0700`，配置文件为 `0600`。Windows 直接运行时只使用环境配置。不要提交、打包、公开挂载或共享该目录；备份也须作为密钥保护。Compose 将其放在 `/app/.fooocus-state` 的命名卷 `fooocus-state` 中，空卷从镜像内 `0700`、UID/GID `65534:65534` 的目录初始化。用同一 Compose 项目重建容器时会保留该卷；`docker compose down -v` 会删除它。

## 部署边界

- 默认保持本机环回访问。此应用没有账户系统、每用户配额或内置限流；管理员令牌只保护详细设置和写入，不保护生图入口。需要远程访问时，通过 HTTPS 反向代理提供整个站点（含生图和设置接口），启用访问认证与限流，并确保后端不能绕过代理直接访问。代理宜使用会话 Cookie 或 VPN 等访问控制，避免与设置接口的 `Authorization: Bearer …` 冲突；向后端保留 `Authorization` 和 `Origin` 请求头。关闭代理、WAF、APM 的请求体记录，不记录认证头或其他凭据。
- 在反向代理后设置 `FOOOCUS_WEB_ORIGIN` 为浏览器访问的精确来源，例如 `https://fooocus.example.com`（协议、主机和必要时的端口，不含路径或尾斜杠）。这是访问 Fooocus 的地址，不是 Images API 的地址。写入设置时会检查浏览器来源；来源检查不能代替认证。
- 网页配置的 API 和结果图片下载只连接经过检查的公网地址：若 DNS 返回环回、私有、链路本地或其他非公网地址就拒绝；连接使用检查过的 IP，并按 URL 主机名验证 TLS，不跟随重定向。此检查不能判断公网服务是否可信，也不能替代可信 DNS 解析器和网络级出站限制（生产环境建议只放行信任的服务商，并阻止访问内网、链路本地地址和云元数据端点）。应用的出站连接不使用环境代理变量。

## 服务端配置

| 环境变量 | 默认值 / 行为 |
| --- | --- |
| `OPENAI_API_KEY` | 服务端 Bearer 凭据；官方端点需要密钥。 |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1`。填 API 根路径（包括服务商要求的 `/v1` 等），不要填具体 `/images/...` 路径。服务端环境可指定其他 HTTPS 端口或受信任的内网 HTTPS 服务，也允许环回地址上的 HTTP（如本地 mock）；网页设置没有这些例外。 |
| `OPENAI_IMAGE_MODEL` | `gpt-image-1.5`；兼容模式下改为网关实际支持的模型名。 |
| `FOOOCUS_IMAGES_MODE` | `openai`；第三方网关按协议需要设置为 `compatible`。 |
| `FOOOCUS_ENABLE_EDITS` | 官方模式默认开启，兼容模式默认关闭；用 `1` / `0` 切换。 |
| `FOOOCUS_EDIT_IMAGE_FIELD` | 兼容模式默认 `image`，按网关约定可用 `image[]`；官方使用 `image[]`。 |
| `FOOOCUS_IMAGE_RESPONSE_FORMAT` | 默认省略；仅兼容模式可显式设置 `b64_json` 或 `url`。 |
| `FOOOCUS_RESULT_HOSTS` | 默认禁止取回 URL 图片。需要时在服务端设置逗号分隔的精确主机名，只允许受信任的公共 HTTPS 图像主机；不要填通配符、协议、端口或路径。 |
| `FOOOCUS_IMAGE_TIMEOUT` | 默认 120 秒，可配置（最大 600 秒）。 |
| `FOOOCUS_ADMIN_TOKEN` | 默认未设置，禁用网页管理员设置；配置独立的随机令牌后重启。 |
| `FOOOCUS_WEB_ORIGIN` | 可选；反向代理部署时设为浏览器实际访问的精确来源。 |
| `FOOOCUS_STATE_DIR` | 默认是源码目录中的 `.fooocus-state/`；Compose 使用命名卷中的 `/app/.fooocus-state`。 |

按 [OpenAI Images 参考](https://platform.openai.com/docs/api-reference/images) 使用 `POST /images/generations`（JSON）和 `POST /images/edits`（上传时使用 multipart）。官方 GPT Image 不发送旧式 `response_format`，读取 `data[].b64_json`。网页设置不发送 `response_format`，也不沿用服务端的编辑字段覆盖：官方编辑使用 `image[]`，兼容编辑使用 `image`。兼容端点可返回 `data[].b64_json` 或 `data[].url`；优先使用 Base64。结果 URL 只能用 HTTPS 443，由服务端按 `FOOOCUS_RESULT_HOSTS` 获取，不跟随重定向、不携带 API 密钥，也不交给浏览器直接访问；网页设置不会放宽允许名单。仅支持同步 Images 形状，不保证兼容所有网关、模型、尺寸或编辑类型；不支持私有异步任务协议、聊天接口或 Responses API。

## 验证

```sh
python -m unittest discover -s tests -v
```

也可以在一个终端运行 `python tests/mock_images.py`，然后在另一个终端启动实际界面（POSIX shell）。使用独立的临时状态目录，避免读取现有的网页配置；本地 HTTP mock 只能从服务端环境配置，不要在网页中填写。以下命令适用于 mock 与 Fooocus 直接运行在同一台主机上；容器的环回地址不是宿主机。

```sh
(
  unset FOOOCUS_ADMIN_TOKEN FOOOCUS_WEB_ORIGIN
  mock_state_dir=$(mktemp -d) || exit 1
  trap 'rmdir "$mock_state_dir"' 0
  FOOOCUS_STATE_DIR="$mock_state_dir" OPENAI_BASE_URL=http://127.0.0.1:8765/v1 \
    OPENAI_API_KEY= OPENAI_IMAGE_MODEL=gpt-image-1.5 FOOOCUS_IMAGES_MODE=compatible \
    FOOOCUS_ENABLE_EDITS=1 FOOOCUS_EDIT_IMAGE_FIELD=image FOOOCUS_IMAGE_TIMEOUT=120 \
    FOOOCUS_IMAGE_RESPONSE_FORMAT= FOOOCUS_RESULT_HOSTS= python launch.py --port 7866
)
```

打开 <http://127.0.0.1:7866> 验证生图和参考图编辑。测试只使用本地 mock，不调用真实生图服务。

上游：[lllyasviel/Fooocus](https://github.com/lllyasviel/Fooocus)，许可见 `LICENSE`。
