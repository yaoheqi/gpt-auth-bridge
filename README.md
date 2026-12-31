# GPTAuthBridge

ChatGPT 账号认证与会话管理工具，支持协议登录、多工作区 RT 获取、会话转换、自动测活及 CPA / Sub2API 推送。仓库名与 npm 包名为 `gpt-auth-bridge`；应用使用 Node.js，只有一份根目录 `.env`、一个启动入口和一个 HTTP 端口。

基于 [gtxx3600/GPTSession2CPAandSub2API](https://github.com/gtxx3600/GPTSession2CPAandSub2API) 开发，使用 [MIT 许可证](LICENSE)。原始贡献者与历史整理说明见 [AUTHORS.md](AUTHORS.md)。

## 本地启动

需要 Node.js **22.19.0 或更高版本**、Python、curl_cffi 和 Playwright Chromium。在项目根目录执行：

```powershell
npm ci
python -m pip install -r requirements.txt
python -m playwright install chromium
Copy-Item config.example.env .env
npm start
```

打开 **http://127.0.0.1:4173**。Windows 安装上述依赖后，可双击 `start.bat` 在后台启动，服务就绪后自动打开浏览器；双击 `stop.bat` 关闭当前项目的服务及其 Python/Chromium 子进程。

启动地址沿用 `.env` 和环境变量中的 `HOST`、`PORT`，重复启动会复用已有服务。端口冲突或启动失败时显示提示；启动失败会清理本次进程。启动记录和日志位于被忽略的 `runtime/` 目录（`local-server.json`、`local-server.log`、`local-server.error.log`）。命令行可用 `start.bat -NoBrowser -NoPause` 跳过自动打开页面及出错暂停，`stop.bat -NoPause` 可用于自动化关闭。

- `HOST` 默认 `127.0.0.1`，`PORT` 默认 `4173`。
- `PYTHON` 可指定 Python 路径；默认查找根目录 `.venv`、旧 `login-service/.venv` 和系统 PATH。
- Codex OAuth 的 `originator` 与 User-Agent 默认按官方 Rust 客户端 0.172.0 的格式生成；如上游兼容性要求固定值，可通过 `OPENAI_CODEX_USER_AGENT` 覆盖（仅接受 1–200 个可打印 ASCII 字符）。
- 默认出口遵循服务器 `OPENAI_PROXY_URL`，未配置时直连，不会隐式使用本机 `127.0.0.1:7890`；服务器还可设置前置代理 `PROXY_CHAIN_URL`。不再提供单独的服务器内置代理池，也不读取旧的 `APP_PROXY_POOL` / `PROXY_POOL` 环境变量。
- 协议登录页面统一提供“默认出口”“本地代理”和“自定义代理池”三种模式；本地代理端口、代理池和模式都保存在当前浏览器，并随请求发送。默认出口兼容已有 `proxyMode: direct` 设置，服务器代理凭据仅保存在服务器配置。本地代理默认使用 `127.0.0.1:7890`，可在页面修改端口；自定义代理池为空时仍直接连接。
- 自定义代理池支持 `hostname:port:username:password`、`socks5://username:password@host:port`、`username:password@hostname:port` 和 `hostname:port@username:password`，可混合使用，每行一个或用分号分隔。用户名、密码中的 `@`、`:`、`%` 等特殊字符需要 URL 编码。

## 浏览器保存数据

账号、密码、TOTP、Session、Cookie、个人及工作区 RT、页面输入、协议登录代理池、结果与 Sub2API / CPA 设置仅保存到当前浏览器同源的 IndexedDB。整个工作区使用 AES-GCM-256 加密，每次保存生成新的随机 IV；不可导出的 CryptoKey 也仅保存在该浏览器中。旧版明文工作区首次读取时自动迁移，解密失败不会覆盖原数据。需要 HTTPS 或 localhost；没有加密能力时不会退回明文保存。刷新页面可恢复已完成的结果并继续导出；更换浏览器、设备或站点地址不会自动同步。此加密用于保护本地存储内容，不抵御同源恶意脚本或已被控制的浏览器。

服务器只在单次请求期间临时处理浏览器提交的数据。内部沿用 SQLite 仓库接口，但每个请求独立使用 `:memory:` 数据库，请求结束或断开即释放，不产生数据库、设置文件、账号日志或推送队列。只提交上一次的账号 ID 无法读取数据，调用方必须同时提交自己的 `browserState`。服务器重启不影响已保存在浏览器的结果，进行中的操作需要重新发起。

在线请求仅初始化账号和配置所需的内存表，不创建后台任务、outbox 或迁移历史。更新单个账号时只写入该账号；请求结束时同时清理账号、配置缓存、队列完成值和临时密钥。API 路由区分大小写，未知及已退役接口会在创建账号运行时之前拒绝。

浏览器工作区带独立的业务 `schemaVersion`，旧快照自动迁移；无法识别的新版本不会被覆盖。转换只持久保存原始输入和文件来源，刷新后在本地重建导出格式，不重新触发测活。普通保存最多保留一份正在写入和一份最新待写快照；凭据变更、清空和推送前保存使用提交屏障，确认加密保存完成后再继续。

顶部提供两种清空操作：“清空登录数据”删除账号输入、密码/TOTP、Session/RT、日志及转换和推送结果，保留自定义代理、Sub2API、CPA 配置和导出参数，并重新加密保存；“清空所有数据”同时删除所有浏览器配置和加密密钥。浏览器禁止存储或空间不足时页面会提示，请及时下载。主动下载的文件保存在用户设备；用户主动推送至 Sub2API / CPA 后，数据由目标服务管理。

多个标签页共用同一份浏览器数据。保存使用 IndexedDB 事务校验版本；其他标签页更新数据后，旧页面会停止请求并提示刷新，避免覆盖新结果。清空数据会通知其他标签页刷新，并保留一个不含用户信息的版本计数，防止旧页面重新写回凭据。禁用 BroadcastChannel 的浏览器仍由事务版本校验保护。

批量 SSE 在账号完成时只同步该账号，结束时同步一次完整状态；页面合并短时间内的保存。响应缓冲过大或客户端长时间不读取时，服务会断开请求并释放临时数据。

账号进度按发生变化的账号增量更新，保留日志滚动位置和“阶段耗时”的展开状态。阶段耗时随进度发送并保存到当前浏览器，刷新后仍可查看；持续更新不会重建整个账号列表。

普通浏览器保存尚未完成时，后续普通更新只保留再次保存的意图，完成后再从最新状态构建快照，避免反复序列化和复制最终会被替换的数据。必须提交的保存及离页保存仍立即入队。进度事件优先按邮箱直接查找记录，账号卡片只遍历本次发生变化的记录。定时测活租约仅传输协调所需的账号标识及凭据版本字段，不携带 Session、Cookie 或工作区令牌；租约响应不再附带前端未使用的完整账号快照。

所有任务并发统一由根目录 `.env` 的 **`TASK_CONCURRENCY=10`** 设置（范围 1–30，修改后重启）。协议登录、2FA 重设、测活、退出会话和账号批处理使用同一个全局任务队列；多个请求、浏览器同时操作也不会叠加突破上限。页面只展示服务端配置，旧浏览器设置和 API 请求中的并发值不会覆盖它。Sub2API 的“导出账号并发/每账号并发”是导出 JSON 中各账号的 `concurrency`，默认 **50**，可在页面修改；已有浏览器保存的设置仍生效。此值与本工具执行并发无关。

HTTP worker 数量和 Chromium 辅助验证并发均使用 `TASK_CONCURRENCY`（范围 1–30）。全局设置为 10 时，两者上限均为 10；设置为 5 时均为 5，不再单独配置浏览器并发。默认启动并预热 **10 个 Python HTTP worker**，固定保留 10 个，退出的空闲 worker 自动补起。启用浏览器复用时，Chromium 默认启动并常驻 5 个（不超过任务并发），其余按需扩展；超过容量排队，断开后取消等待；浏览器验证属于已占用的账号任务，不会额外增加账号任务并发。账号交接前清理 Session，同账号的工作区仍顺序授权。

设执行并发为 N，需要处理数据的 API 请求最多 `max(16, 4×N)` 个（健康检查、指标等轻量查询除外），超出容量在解析请求体前返回 429。账号及执行池的等待队列设有上限 `max(32, 4×N)`，排队最长 90 秒；单账号执行最长 15 分钟（不含排队），资源回收预算为 5 秒。这些边界保留统一执行并发，不引入新的页面并发参数。新测活会取消旧测活；取消在途 HTTP 时终止 Python，确认进程退出后才复用容量。未能确认退出的 worker 会隔离容量，避免新旧进程叠加。任务超时不能证明远端写操作未生效。

协议登录的浏览器辅助只获取登录所需的一个验证结果，不再额外等待注册流程结果；Chromium 路径查找复用已启动的 Playwright 驱动。验证计算分段让出事件循环，避免阻塞其他账号请求、进度日志和取消操作。

批量登录推荐启用短时进程复用，示例配置已设置 `BROWSER_REUSE_ENABLED=true`。启动时预热 `BROWSER_RESIDENT_COUNT=5` 个 Python、Playwright 和 Chromium 进程，退出后自动补齐，随后任务复用进程；每次辅助验证仍新建并关闭独立浏览器 Context，Cookie、本地存储、代理和 User-Agent 按任务隔离。进程池按需扩展，上限为 `TASK_CONCURRENCY`；超出常驻数量的空闲进程会回收。`BROWSER_RESIDENT_COUNT` 可设为 0 关闭预热，默认 5，并限制在任务并发以内。预热只启动浏览器，不访问上游站点。`BROWSER_REUSE_IDLE_MS=60000`（范围 1000–300000）控制空闲回收，`BROWSER_REUSE_MAX_TASKS=20`（范围 1–100）控制每个进程完成验证的次数；异常、取消、超时也会触发回收。已有 `.env` 需添加或修改这些配置并重启；未设置复用开关或显式设置为 `false` 时，每次任务结束都会回收进程。时间和次数配置非法时回退默认值，超出最大值按最大值处理。测试使用本地模拟页面验证隔离、代理切换及冷暖启动耗时，不代表真实上游登录速度或成功率。

辅助验证共用 120 秒预算，包括 requirements 请求、第三方验证、浏览器排队与恢复。配置浏览器回退时，第三方验证最多使用剩余预算的一半，给回退保留时间。浏览器意外关闭最多重建一次；取消、超时、上下文不匹配不会触发整段密码/TOTP 重放。资源回收仍有独立的 5 秒预算，未确认进程退出前不释放其容量。

登录浏览器接收当前 device ID 和 flow，SDK 结果必须与之完全一致，缺失或不匹配返回 `VALIDATION_CONTEXT_MISMATCH`；不再把注册流程结果改写成登录结果。此契约已用本地 SDK fixture 验证，真实上游兼容性仍需验证；不接受通过改写字段绕过不匹配。账号 JSON/SSE 的 `validationFailure` 仅保留错误码、阶段、尝试次数和清理错误码，前端按码提示。`/api/system/metrics.browsers.diagnostics` 汇总启动、断连、页面崩溃、恢复和回收原因，并记录最近一次 Python Worker 退出码/信号（不是 Chrome 的退出码）；不保存账号、URL、Cookie、令牌或原始 stderr，重启后清零。

`/api/system/config` 返回服务端固定并发；`/api/system/metrics` 的 `tasks`、`browsers` 展示任务和辅助浏览器的上限、占用与排队，`workers` 展示固定 HTTP worker 数量和租约情况，`requests` 展示请求容量、占用和拒绝次数。

`/api/system/metrics.stageTimings` 按固定阶段汇总排队、代理预检、HTTP 请求、密码/TOTP、工作区授权和浏览器启动/导航/验证等耗时。次数、失败数、取消数、平均值和最大值自进程启动累计；P50/P95 仅统计各阶段最近 512 次样本。每个账号的进度卡片提供“阶段耗时”，对应流水线响应的 `timings` 和 SSE 的 `account_timing` 事件。账号执行总耗时不含排队；父阶段包含子阶段，同一阶段多次调用累计，各项不能直接相加。全局统计不记录账号、代理地址或凭据，重启后清零。

旧 `BROWSER_CONCURRENCY`、`SENTINEL_BROWSER_CONCURRENCY`、`OAUTH_CONCURRENCY`、`OAUTH_BATCH_CONCURRENCY`、`ALIVE_CHECK_THREADS`、`SESSION_RELOGIN_THREADS` 和 `CURL_CFFI_*POOL_SIZE`/`CURL_CFFI_WORKERS` 均不再控制并发，可从已有 `.env` 删除。CLI 不再接受 `--concurrency`，统一读取配置文件。容器默认 `APP_PIDS_LIMIT=2048`，为 Chromium 的进程和线程留出空间；CPU 和内存分别由 `APP_CPU_LIMIT`、`APP_MEMORY_LIMIT` 控制，默认上限为 4 核、6 GiB；临时目录上限为 512 MiB。实际资源需求取决于浏览器页面和代理延迟，提高并发时应同时调整资源限制。

服务器后台任务已停用；推送在当前请求内完成，失败时在浏览器保留结果供重试。`.env` 仅保留服务运营配置，不写入用户提交的数据。旧 SQLite 和 settings.json 不会被加载。

## 模型测试

顶部“模型测试”提供独立工作台，默认模型为 `gpt-6.3-astra`，也可选择或输入其他模型。可在本页“导入账号”中粘贴 Session、CPA、Sub2API JSON，或批量上传 JSON/TXT 文件，导入后自动测活；格式转换、批处理工具和协议登录共用同一组账号。只有本次页面会话中测活 HTTP 200 的账号参与测试，失败、尚未测活以及已识别为 free 的账号不进入队列；页面显示跳过的 free 账号数量，全部为 free 时禁用开始测试。套餐优先采用本次测活返回的信息，缺失时使用导入凭据的套餐；个人与各工作区分别判断，API 地址 / Key 模式不受此筛选影响。刷新后保留账号，进入模型测试时自动重新测活，也可点击“重新测活”。

协议登录返回的 Session、个人 OAuth 和各 Business 工作区凭据会自动用于格式转换、批处理和模型测试，不需要下载后重新导入。原始输入和登录账号快照仍各自只在浏览器加密保存，其他格式按需生成；同一邮箱和工作区的登录凭据更新后自动替换旧版本并重新测活。退出会话或退出工作区后，已撤销的登录凭据会从共享结果移除，原输入中曾被该登录账号接管的旧凭据不会重新生效。切换页面或批处理操作保留测活和模型测试结果。批处理保留导入的 Sub2API 元数据，同时也支持其他可转换账号格式。协议登录页面会带入共享数据中具备邮箱、密码、2FA 的账号，也可点击“使用共享账号”；仅有 Token 的账号仍可转换和测试，但不能凭空补齐登录凭据。清空登录数据会同时清除上述共享结果。

API 接入模式支持基础地址（例如 `https://example.com/v1`）或完整接口地址、API Key，以及 Responses / Chat Completions 两种协议。地址需能从服务器访问；Key 仅保留在页面内存，不持久保存。两种模式均按服务器配置的 `OPENAI_PROXY_URL` 出口发送请求，未配置时直连。

“测试模型”下方可设置“思考程度”，初始为中等（medium），可选择模型默认、none、minimal、low、medium、high、xhigh 或 max。账号测试每题只发送一次请求。Codex 0.169.0 在 gpt-6.2-astra 上选择 ultra 时会启用任务委派，主请求采用模型目录指定的 xhigh。账号测试因此禁用 ultra。自定义 API 若提供 ultra 扩展，可选择该档并按原值发送。账号模式与 API 模式均使用本轮选择，测试期间锁定，结果标题显示所选程度；配置保存在当前浏览器。Responses 使用 `reasoning.effort`，Chat Completions 使用 `reasoning_effort`；“模型默认”不发送该参数。具体可用值取决于模型和接入服务，不支持的值会由上游拒绝，不会自动降级重试。

每个目标默认仅运行糖果题（沿用参考项目的摸馒头题，预期答案 21）；勾选“同时测试鹈鹕题”后增加动画题。页面调度和服务端统一使用配置文件中的 TASK_CONCURRENCY（例如配置为 10 时最多并行执行 10 题），不再固定为两题。结果区优先适配首屏高度，阶段、首字时间、耗时和输出 Token 默认收在“过程与统计”中。答案支持 Markdown 排版和原文切换。鹈鹕 HTML/SVG 在输出过程中约每 1.5 秒刷新预览，以 1024×768 画布缩放展示，点击画面即可放大；普通预览和放大窗口可同步暂停/继续 CSS 与 SMIL 动画，暂停动画不停止生成。预览保留独立沙箱来源，移除模型脚本和外部资源，仅允许应用固定的动画控制脚本通过随机 CSP nonce 运行；动画质量由用户评审。停止、超时或失败后保留已生成的部分内容，本轮结果不持久保存；显式选择 xhigh、max 或 API 的 ultra 时，单题从请求上游开始最多等待 20 分钟，其他选择为 150 秒。首字时间以收到可展示的正文为准，超时会提示当时在等待响应头、首字还是生成完成。

## 换绑邮箱接口与脚本

两步接口均为 `POST`，请求头为 `Content-Type: application/json`：

- `/api/v2/accounts/change-email/begin`：提交 `accessToken`、新邮箱 `email`，发送验证请求。可传 `auth0_client_id`，默认使用请求示例中的客户端 ID。
- `/api/v2/accounts/change-email/verify`：提交同一账号的 `accessToken`、同一新邮箱 `email` 和六位数字字符串 `code`（保留开头的零）。

两步均可传 `accountId`（对应 `chatgpt-account-id`）、`cookie`（完整 Cookie 请求头值）、`deviceId`、`proxyUrl`（HTTP(S) / SOCKS5 代理，省略时直连）。接口无状态，不保存 Token、Cookie 或验证码，也不修改浏览器中的账号记录。成功返回 `{ "ok": true, "step": "begin", "email": "new@example.com", "status": "verification_required" }`；verify 成功时 status 为 `verified`。上游响应格式未提供，当前接受成功 HTTP 状态下的 JSON 对象或空响应，并拒绝显式失败结果；仍需实际账号联调确认上游行为。

启动服务后，在已被 Git 忽略的 `credentials.change-email.json` 中填写：

```json
{
  "accessToken": "YOUR_ACCESS_TOKEN",
  "email": "new@example.com",
  "accountId": "YOUR_CHATGPT_ACCOUNT_ID",
  "cookie": "YOUR_COOKIE_HEADER",
  "deviceId": "YOUR_DEVICE_ID"
}
```

```sh
npm run account:change-email -- begin --input credentials.change-email.json
npm run account:change-email -- verify --input credentials.change-email.json --code 012345
```

脚本默认连接 `http://127.0.0.1:4173`，可用 `--base-url` 指定服务地址，`--email` 覆盖文件中的新邮箱。验证码也可放在输入文件的 `code` 字段中。两步应使用相同的凭据和代理出口。脚本不自动重试；超时或断连后应先检查实际结果。换绑成功后重新登录，并更新本地账号邮箱及凭据。

## Team 协议结账

参考 PAY.153 的 `checkout_payload` / `create_checkout` 实现，Team 请求使用 `checkout_ui_mode: custom`、`entry_point: team_workspace_purchase_modal` 和 `check_card_proxy: true`。服务端支持 `oaics_…` 原生会话及带支付实体的 `cs_live_…` / `cs_test_…` 会话，返回 `https://chatgpt.com/checkout/{processor_entity}/{checkout_session_id}`，不再依赖 Stripe 支付长链接。OAICS 未返回支付实体时沿用参考项目的 `openai_ie` 默认值；Stripe 会话不猜测实体。仍兼容上游直接返回的可信支付 URL。接口额外返回 `checkoutUiMode`，有会话信息时返回 `checkoutSessionId` / `processorEntity`。

本功能负责创建 Team 结账会话并打开支付页面，不执行支付确认或自动扣款，也不生成 Sentinel 验证令牌。若上游要求额外访问验证，会显示对应错误；测试使用模拟上游响应，真实账号、优惠资格及最终金额仍需在支付页面确认。

顶部“协议登录”右侧的“Team 协议结账”使用左侧团队配置、右侧当前配置与地区币种表的布局。支持粘贴完整 Session JSON 或 Access Token、填写工作区名称、至少 2 个席位、月付/年付，以及优惠码或带 promoCode 参数的完整优惠链接。已有工作区 ID（留空新建）与货币设置位于展开项中；账单默认 EG / EGP，切换地区自动同步币种，也可在展开项修改货币。生成后可复制链接、手动打开，或勾选自动打开支付页面；若弹窗被拦截，使用结果区的打开按钮。

Token 输入会处理 JWT 的粘贴换行、零宽字符、Bearer 前缀、JSON 字符串引号和 Markdown 代码块，保留实际 Token 内容；混入标签、多个 Token 或其他文本时给出具体格式提示。本地解析通过仅说明格式可接受，登录有效性仍由支付服务判断。

默认选择“内置代理”，服务端从本地 `.env` 的 `TEAM_CHECKOUT_PROXY_URL` 读取地址（修改后重启）；部署时需单独配置，不将真实凭据提交到代码仓库或发送到前端。未配置时明确提示，不回退直连。可切换“自定义代理”或“服务器直连”，选项采用与协议登录一致的单选布局，仅在自定义模式显示地址输入。自定义代理支持 host:port:user:password、user:password@host:port、host:port 以及带可选认证的 HTTP(S) / SOCKS5 / SOCKS5H URL；代理必须能从运行本工具的服务器访问。自定义代理只用于本次生成请求，连接失败不会回退直连，请求结束后释放代理连接；自定义代理凭据不纳入浏览器持久化，不写入服务器存储或日志。

页面通过同源 POST /api/v2/team/checkout 请求服务器，由服务器复用协议登录的 curl_cffi HTTP 传输层向 ChatGPT 支付接口发起请求，避免普通 Node fetch 与浏览器传输行为差异导致的访问验证拦截。自有代理和直连均使用该传输层；直连明确忽略环境代理，自有代理失败不回退直连。30 秒超时，不自动重试，不跟随重定向，每次请求完成释放独立会话。Session JSON / Access Token 不纳入浏览器持久化，不写入服务器存储或日志；成功后清空输入。清空本地数据会取消在途生成并清除结果。此功能仅生成结账链接，实际套餐、地区、优惠资格和最终金额以支付页面为准。

失败响应的 diagnostics 与服务日志中的 team_checkout_failed 区分 TLS 握手失败、代理认证失败、HTML 访问拒绝/验证页和支付 API JSON 拒绝。只记录固定错误分类、已知错误码、HTTP 状态、响应格式及是否使用代理链，不记录 Token、Cookie、代理地址、优惠码或原始响应正文。收到 403 不足以单独认定为账号、优惠码或请求头问题；TLS 错误发生在读取支付 HTTP 响应之前。

## 浏览器定时测活

定时测活默认关闭，在推送目标左侧通过“测活：关闭 / 开启”单选按钮控制，选择加密保存在当前浏览器。必须先选择 Sub2API 或 CPA 并保存完整推送配置，才允许开启；Sub2API 还需要选择推送分组。配置不完整时会回到“关闭”并提示原因；改为“不推送”或切到未配置的目标也会关闭测活，补齐配置后需手动重新开启。开启后，有已保存登录凭据（邮箱、密码、TOTP）和 Session / OAuth 访问令牌的账号才会每 60 秒检查一次。页面显示状态和最近结果。关闭测活或清空登录数据会停止执行并释放租约。

测活兼容 Web Session、个人 OAuth 和工作区令牌。只有明确失效才直接执行密码/TOTP 的“全部工作区 RT”流程，保存新凭据并推送非 free 账号，与手动选择的登录模式无关。已确认失效的旧 Web Session 会被清理，后续使用新 OAuth 令牌测活，避免旧 Session 引起反复重登。网络错误、403 验证拦截、429 限流不触发重登；临时重登失败以 5、10、20、30 分钟退避。明确的账号删除/停用/不存在、密码错误、2FA 凭据错误会持久标记在当前浏览器中，停止该账号的自动检查和重试；页面列出跳过原因，修正凭据并手动登录成功后恢复。Sub2API 根据邮箱、工作区 ID 和所选分组匹配并更新已有账号，匹配重复时暂停该项；CPA 更新同名认证文件。

定时器、账号和配置均由当前浏览器持有，并发仍共用 `TASK_CONCURRENCY`（默认 10）。Web Locks 和加密存储版本检查避免同一浏览器多个标签页重复执行。独立浏览器访问同一服务时，服务器按邮箱发放 180 秒的内存租约：同一账号仅一个浏览器测活、重登及自动推送，不同账号可并行。每分钟续约，执行期间每 30 秒续约；服务器还会锁住正在执行的请求，避免长任务被另一浏览器接管。负责的浏览器关闭/掉线且在途请求结束后，租约到期，其他浏览器在下一轮检查时接管（通常约 3–4 分钟）。显式关闭会提前释放空闲租约。

协调服务仅在进程内保留带随机盐的账号/凭据/持有者摘要、到期时间和错误类别，不保存明文账号、密码、2FA、令牌或推送配置，也不写数据库/磁盘。相同错误凭据的停止状态临时共享 24 小时；各浏览器自己的停止标记持续保留。服务重启会清空协调状态；该实现适用于当前单实例部署，多实例需要共享的租约协调存储。新令牌仍只更新执行任务的浏览器，其他浏览器接管时使用自己的凭据，不会自动同步配置或新令牌。

正在手动操作时推迟检查。页面必须保持打开，后台标签页节流或设备休眠会延迟执行，恢复后继续，不补发积压轮次。所有浏览器都关闭后无法继续定时运行。

“清空所有数据”位于“浏览器本地解析”左侧，点击后须确认，将同时删除账号、代理和推送配置，并停止测活；“清空登录数据”保留配置。

## Sub2API / CPA 推送

协议登录标题右侧通过“不推送 / Sub2API / CPA”单选按钮选择目标，默认不推送；格式转换页面在工具栏显示同一组控件。两种服务分别使用独立配置弹窗；保存配置只写当前浏览器的加密工作区，不调用服务器设置保存接口。

格式转换工具栏在“测活”和“推送”之间提供“跳过 free”勾选按钮，默认开启，对 Sub2API / CPA 的新推送均生效；取消勾选即可包含 free 账号。套餐优先采用本次测活信息，缺失时读取导入凭据，每个个人 / 工作区分别判断；按钮旁显示当前下载范围内跳过的数量，全部跳过时禁用推送。此设置不改变下载内容或已有推送记录的重试范围，也不改变协议登录自动推送规则。选择加密保存在当前浏览器，清空登录数据时保留，清空所有数据时恢复默认开启。

- **Sub2API**：填写地址和 Admin Key，读取 OpenAI 分组，选择一个或多个推送分组后保存。可勾选“为推送账号指定代理”，读取并选择 Sub2API 中的代理项；启用后批量导入和自动更新都会写入所选 `proxy_id`。协议登录导出与推送共用账号参数，账号 `concurrency` 默认 50；Session 转换沿用转换区的导出参数。
- Session 转换会保留输入中的真实 `refresh_token` 和 `id_token`；Sub2API 推送也支持只有 `access_token` 的账号。只有 AT 时无法在过期后自动续期；协议登录生成 RT 的流程仍要求完整的 AT/RT。账号校验失败会指出序号和缺失字段，不会误报为地址或网络问题。
- **CPA（CLIProxyAPI）**：填写服务地址和 Management Key，可测试连接。标准 CPA 的认证文件接口不支持 Sub2API 式账号分组；模型前缀用于路由。按当前 CPA 导出格式上传 `type: codex` 的 JSON 认证文件；文件名包含邮箱和账号/工作区标识的摘要，同一邮箱的个人及不同工作区不会互相覆盖，相同账号重复推送会更新同名文件。
- **使用方式**：格式转换页面点击“推送转换结果”，范围沿用下载范围，格式由目标决定。协议登录选择目标并保存配置后，全部工作区 RT 完成时，按每个个人/工作区凭据自己的 `plan_type` 自动推送非 `free` 账号；`free` 或类型缺失的账号不推送。全部被过滤时显示跳过提示，不发送推送请求。协议登录不再提供个人/Business 手动推送按钮；手动下载仍包含所有类型，不受自动推送筛选影响。
- **结果与重试**：发送前先在浏览器加密保存操作编号、条目标识和待确认记录。网络中断、未知响应或刷新后，尚未确认的条目显示“待核对”，阻止直接重复推送。点击“核对远端结果”只读取目标服务；确认此次凭据已存在则标记成功，完整查询确认不存在后才允许人工重试。已有不同凭据、重复账号或查询不完整时继续保留待核对。远端明确拒绝的可重试条目可直接人工重试；刷新不会自动重发。
- **推送历史**：记录仅保存在当前浏览器。已确认成功的条目移除完整凭据副本，保留身份和状态；最多保留最近 50 次全部成功的操作。未完成、待核对和失败记录的必要凭据继续保留，清空登录数据时一并删除。

浏览器只在读取分组、测试连接、推送或核对时提交所选服务的管理密钥；普通登录和导出请求不携带这些密钥。`/api/push/*` 接口直接在请求内转发，完全绕过 SQLite 设置/账号仓库，不保存配置、文件或后台队列。转发不跟随重定向，避免将密钥发送到其他地址。推送与其他任务共享 `TASK_CONCURRENCY`，默认执行并发为 10。同目标同账号的在途操作顺序执行，协调器只暂存带随机盐的摘要和等待状态，请求结束后释放，不缓存凭据或推送结果。

只读核对接口为 `POST /api/push/sub2api/reconcile` 和 `POST /api/push/cpa/reconcile`。Sub2API 核对完整分页列表中的邮箱、工作区、所选分组及凭据版本；CPA 先读取完整文件列表，再通过 `GET /v0/management/auth-files/download?name=...` 核对内容。目标不支持读取完整凭据时显示待核对，需在目标服务人工确认。

接口按参考项目实现：Sub2API 的 `GET /api/v1/admin/groups/all`、`GET /api/v1/admin/proxies/all`（旧版本回退 `GET /api/v1/admin/proxies`）、`POST /api/v1/admin/accounts/batch`（`x-api-key`，读取逐项 `results`）；CLIProxyAPI 的 `GET /v0/management/auth-files`、`POST /v0/management/auth-files?name=...`（`Authorization: Bearer`，原始 JSON 文件内容）。参考源码为本地 Sub2API `535486b93` 的 `account_handler.go`，以及 Cockpit Tools `b3fc6bd` 内附 CLIProxyAPI 的 `auth_files.go`、`handler.go`。

## 登录模式

正式登录前，先通过该账号实际选中的代理（含首跳链路）访问 OAuth 入口并跟随跳转，确认能到达登录页。检测不携带账号邮箱、密码、TOTP 或已有 Cookie；页面显示脱敏代理地址、结果和耗时。检测失败不提交账号凭据，直连模式同样检测。每个登录流程只检测一次，成功后保持原代理；Session 流程重试时重新检测。`APP_PROXY_PREFLIGHT_TIMEOUT_MS` 设置检测总超时，默认 15000 毫秒。检测通过仅代表当时链路可用。

“默认出口”使用服务器配置的固定代理，未配置时使用服务器直连出口。HTTP 连通性检测通过不保证后续浏览器辅助验证获准访问：验证页面返回 403、429 或明确的 Cloudflare challenge 时，会显示“上游访问受限”或“上游请求限流”并停止自动重试。此时不能据此判断密码或 2FA 是否正确；请按提示在官方页面验证或联系服务方核查限制。日志仅在辅助验证完成、实际发送凭据时显示“提交账号密码”或“提交 2FA 验证码”。

仅协议登录、全部工作区 RT、退出全部会话、自踢和重设 2FA 共用密码/TOTP 认证。登录阶段遇到邮箱验证码页面时，会在同一代理、Cookie 和 OAuth 会话中尝试切换到密码页面一次，获准后继续密码和 TOTP。若密码页面仍跳回邮箱验证，或已提交密码/TOTP 后上游额外要求邮箱验证，则显示“需要邮箱验证”并停止本轮自动重试；不会重复发送邮箱验证码或重复提交密码。已有有效 Session 的操作继续优先复用 Session。

协议登录返回 `EMAIL_VERIFICATION_REQUIRED` 时，该账号仍计入失败统计，但会从“重试失败账号”和定时重登队列中移除。重新打开页面时，也会根据已保存的进度和汇总清理旧名单。请在官方页面完成邮箱验证，再手动登录，成功后恢复测活。

密码和 2FA 完成后，工作区选择依次读取当前授权页、当前认证 JSON 响应和旧版会话 Cookie；支持上游使用精简 Cookie 的情况。Web Session 与 Codex RT 各自跟随原 OAuth 回调，2FA 响应缺少地址时不猜测 Codex 授权页。若授权信息缺失，保留当前 Cookie、代理、state、nonce 和 PKCE 续接原授权一次；仍缺失或上游重新要求凭据时停止，并显示“工作区授权失败”或“登录授权未完成”。

默认 **全部工作区 RT**：直接走 Codex OAuth，获取个人 RT，再沿用同一 Cookie、设备和代理连接授权已加入的工作区；不先登录 ChatGPT Web。部分工作区失败仍可导出成功结果。

个人账号与工作区 RT 下载继续使用 Sub2API 的 `sub2api-data` v1 格式。OAuth 的 `client_id` 会扁平写入 `credentials.client_id`；`credentials.expires_at` 使用 RFC3339，供 Sub2API 提前刷新。只有缺少 RT 的纯 access-token 账号才会同时设置账号级 Unix `expires_at` 与 `auto_pause_on_expired: true`；空 RT/ID token、`expires_in` 和重复的 `credentials.account_id` 不再写入。

页面步骤对应“连接 Codex → 账号 / 密码 / 2FA → 获取个人 RT → 授权工作区 → 完成”。开头的代理连通性检查只验证出口能到达认证服务，不执行 ChatGPT Web 登录；没有 Web Session 或已有过期 Session 时，都从 Codex OAuth 直接验证账号。每个工作区单独交换授权码和 RT，复用本次认证；若上游要求再次验证，则按实际授权步骤处理。

工作区列表优先从当前授权页的结构化数据读取，兼容 React Router 流式数据；页面未提供时才读取工作区 Cookie。已完成密码和 TOTP 验证后，缺少工作区数据会明确报错，不再通过重复登录尝试修复。

**仅协议登录**：登录 ChatGPT Web，将 Session 返回浏览器，成功后结束，不再二次测活。原“个人 RT”已合并到全部工作区模式。

“退出全部会话”“自踢”“重设 2FA”优先复用当前浏览器保存的认证数据。退出会话和重设 2FA 使用已有 Web Session 和 Cookie；缺少有效访问令牌时先尝试从 Web Session Cookie 恢复。明确的会话失效或要求重新认证才回退一次密码/TOTP 登录，网络错误、限流和普通 403 不触发这两个操作的重登。自踢优先使用匹配目标工作区的缓存访问令牌，缺少令牌时用已保存 Cookie 授权，必要时才提交密码和 TOTP。“仅协议登录”和“全部工作区 RT”的登录方式不变。

重设 2FA 分为生成和激活两次请求：新密钥及激活信息先返回浏览器，确认加密保存成功后才发送激活请求；保存失败会停止激活，并提供复制和下载备份。激活接口成功后立即更新当前密钥，不再等待 `mfa_info` 成功才保存。若状态查询失败或激活响应丢失，页面保留新密钥及待确认状态，刷新后可使用“继续 / 核对换绑”：尚未提交激活的账号继续激活，已提交的账号只读核对对应验证器，不重新生成密钥。未完成换绑的账号会暂停定时测活重登，旧凭据导入不能覆盖其密钥，恢复过程也不会用旧 TOTP 重新登录。旧版未保存的新密钥无法从 Session、验证器 ID 或 MFA 状态接口反推；请保留当前登录，通过原始生成响应、验证器备份或官方账号恢复处理。

开始换绑前，若上游要求 MFA 近期认证，仍需完成合法登录；一旦发送禁用旧验证器的请求，就不再自动重登。换绑保留 Session、Cookie 和设备指纹。退出全部会话成功后，清理该账号的 Session、Cookie、个人/团队令牌和待推送结果，暂停该账号的定时重登，手动登录成功后恢复。密码、最新 TOTP 和代理/推送配置保留。

更新此流程后须重启服务并刷新页面。页面会先检查服务端是否支持分步换绑，旧服务端不会收到换绑请求；新服务端也会拒绝旧页面的一次性换绑请求。

协议登录仅支持邮箱、密码和 TOTP。“导入文件”位于“退出全部会话”上方，可选择一个或多个 UTF-8 TXT 文件（每个最多 5 MB），每行一个账号，验证通过后追加到输入框并加密保存在当前浏览器；选择功能后才执行。错误行会提示行号，整个文件批次不会部分导入。

文件导入和粘贴使用同一解析器，支持 `email----password----TOTP_SECRET`、`email---password---TOTP_SECRET` 和 `email--password--TOTP_SECRET`。两端连字符数量不同时，按较短端确定分隔宽度（最多 4 个），多余连字符属于密码；例如 `email---password--TOTP_SECRET` 的密码为 `-password`，`email--password---TOTP_SECRET` 的密码为 `password-`。密码内部的连续连字符保留。不再支持邮箱 OAuth、邮箱验证码或接码 API；登录遇到邮箱验证码页面（如 `/email-verification`）会立即失败，不发码、不轮询邮箱。

### 子号自踢

账号输入区右侧的“自踢”位于“重设 2FA”上方。输入邮箱、密码和 TOTP 后点击并确认，将退出这些账号加入的所有非 owner 团队工作区；个人空间、owner 工作区、角色不明确或停用的工作区跳过。退出后需要重新邀请才能加入。

团队识别优先使用工作区结构，兼容 `self_serve_business_prolite` 等套餐名称；类型无法识别会报错，不当作“没有团队”。成员列表允许邮箱为空，仍保留该成员的 ID 参与分页完整性及退出复核；只在唯一匹配当前账号 ID／邮箱后发送自退请求。

`POST /api/v2/accounts/self-leave` 接收所选账号 ID、`confirmed: true` 和当前浏览器账号快照，沿用页面所选代理及全局并发（默认 10）。先读取账号自己的工作区列表，再用其自己的 workspace AT 调用 `DELETE /backend-api/accounts/{workspace_id}/users/{user_id}`，并校验令牌中的工作区和用户身份；不接受调用者指定其他成员 ID。AT 缺失或失效时使用现有密码/TOTP Codex OAuth 授权目标工作区，不依赖 ChatGPT Web 最终 Session。自踢请求遇到 409 或 429 时，各自按 5/10/15 秒最多重试三次，重试耗尽后报告失败；每个工作区单独计数，等待期间可取消。401/403 最多重新认证一次。明确的密码或 2FA 错误停止该账号后续自踢。

删除返回 2xx 仍需复核：优先分页读取完整成员快照，确认本账号已不在其中；自退后无法读取成员列表时，改用本账号完整的工作区清单确认目标已消失。403、部分分页或无法读取都不能计为成功，显示“待确认”。确认退出后只清除已退出工作区的本地凭据；待确认账号暂停定时测活，核对后手动登录可恢复。操作与同账号的定时测活/重登互斥，独立账号仍可并发；所有账号数据仍仅随请求临时处理，并加密返回当前浏览器。

## 代码和检查

- `server.js`、`src/config.js`：唯一入口和环境配置。
- `src/converter.js`：页面服务和会话工具接口；`src/session-network.js`：复用代理和取消机制的测活、用量查询与退出会话。
- `docs/index.html`、`docs/app.css`、`docs/app.js`、`docs/browser-store.js`：页面结构、样式、交互与浏览器存储。
- `docs/workspace-schema.js`：浏览器主数据模型、快照迁移与历史收敛；`docs/operation-contract.js`：浏览器与服务端共享的操作/结果契约。
- `login-service/src/services/auth/`：可独立导入的认证、Session、工作区、2FA 服务及 Flow 能力模块，通过 `composition.js` 注入传输、请求仓库和实时配置读取函数。
- `login-service/src/shared/request-db.js`、`src/bootstrap/sqlite-runtime.js`：精简的请求内数据库；`src/http/`：请求容量和统一操作元数据/错误处理。
- `login-service/src/api/routes/protocol-pipeline-routes.js`：账号登录流水线路由及依赖组装。
- `login-service/`：内部登录、临时数据处理及导出模块，不是独立 npm 项目。

页面使用 `/api/v2/*`，旧 `/api/login-icloud/api/v2/*` 路径仍兼容，但数据同样必须随请求提交。`/api/ready` 检查服务就绪。

JSON/SSE 共享 `schemaVersion`、`operationId`、`requestId`；推送逐项结果携带 `itemId`、`status`、`code` 和 `retryable`。尚未解析出操作编号的早期错误只携带请求编号，避免错误关联到其他操作。通用错误保留兼容的 `error` 字段，并提供顶层 `code`、`message`；已建立的 SSE 流在错误事件中报告实际错误状态。新增操作编号只用于关联响应，不提供服务器任务恢复或查询。

`/api/ready` 还会验证 Python、curl_cffi 和 Playwright Chromium，并实际启动 Sentinel 使用的完整 Chromium、打开本地测试页面；检查结果缓存 60 秒，不访问上游服务。`/api/health` 只检查进程存活。`/api/system/metrics` 可查看请求数量、错误率、平均/最大耗时和 HTTP worker 队列；指标只在内存保存汇总数字，不包含账号、URL、请求内容或凭据。

```powershell
npm test
npm run test:browser
npm run check
npm run check:sensitive-paths
npm run check:runtime
npm run bench:runtime
npm audit --omit=dev --registry=https://registry.npmjs.org
```

`check` 检查所有项目 JS/MJS、HTML 内联脚本和 Python 语法。敏感文件检查覆盖 Git 跟踪文件及未忽略的新文件，正常的本地 `.env` 不会误报，但强行加入 Git 的 `.env` 会被拒绝。浏览器测试包含刷新导出、多标签页冲突、清空后旧数据回写及 BroadcastChannel 不可用的场景。GitHub Actions 在 Windows/Linux、Node 22.19/24 上执行检查，并另行构建和验证只读 Docker 容器。

测试还覆盖取消后的真实 Python 退出、卡住的 worker 回收、请求容量拒绝、跨请求隔离、推送响应丢失/只读核对、保存队列合并及成功历史收敛。`bench:runtime` 只使用 100/500/1000 个合成账号和内存数据库，测量初始化及单账号增量写入，不读取 `.env`、不访问上游，也不代表真实登录速度。

## Docker 部署

Compose 只运行一个应用容器，不挂载持久化数据卷；临时浏览器目录使用 `/tmp` 内存挂载，并禁用容器日志落盘。

Python 直接和传递依赖均固定版本；Docker 基础镜像固定版本与摘要。升级依赖时同步更新锁文件并运行网络、浏览器回归测试。Compose 默认限制 6 GiB 内存、4 个 CPU、2048 个进程/线程，可通过 `APP_MEMORY_LIMIT`、`APP_CPU_LIMIT`、`APP_PIDS_LIMIT` 调整。这些变量由 Compose 转换成 Docker 限制；仅使用 `docker run -e APP_PIDS_LIMIT=...` 不会限制进程数。

镜像内置 Tini 子进程回收器，Compose 同时保留 `init: true`。手动使用 `docker run` 时仍应传入 `--init`，不要覆盖镜像的入口程序。Chromium/Crashpad 退出后留下的孤儿进程需要 init 回收；直接将 Node 作为容器 PID 1 会导致僵尸进程积累。CI 分别验证镜像独立启动及 Docker `--init` 启动，并在真实浏览器自检后验证孤儿进程回收。

`/api/ready` 在本次服务进程首次检查依赖时运行完整 Chromium 自检；成功结果保留到进程退出，失败结果缓存 60 秒后允许重试。其他就绪检查仍逐次执行。需要重新运行完整依赖自检时，使用 `npm run check:runtime`，或在容器中执行 `python3 /app/login-service/scripts/check_runtime.py`。

```sh
docker network create sub2api_sub2api-network  # 网络不存在时执行
docker compose -f compose.prod.yaml up -d --build --remove-orphans
```

Compose 的默认入口为 `http://127.0.0.1:14173`。使用版本化发布或反向代理时，先核对当前部署目录、端口覆盖配置和代理的实际目标。切换后通过用户访问的域名检查 `/api/ready`，并将该域名返回的 `/app.js` 解压后与发布包中的 `docs/app.js` 比对 SHA-256，确认用户拿到新版本。

### Caddy 版本化发布

使用受版本控制的 `scripts/deploy-release.py`，不要复制 `runtime/` 下的历史临时发布脚本，也不要另写省略 `--init`、资源限制或旧实例停用步骤的 `docker run` 命令。该入口在 Linux Docker 主机执行，要求：

- 新源码放在 `ROOT/releases/RELEASE/`，包含本仓库的 Dockerfile、Compose、scripts、docs 和应用源码；`ROOT/current` 是指向旧版本的符号链接。
- 明确指定受限权限的服务器环境文件、旧端口和未占用的新端口。环境文件应包含当前需要保留的业务配置与资源上限；不会自动复制旧容器环境。
- Caddy 容器将指定的 Caddyfile 挂载到 `/etc/caddy/Caddyfile`，管理接口仅在本机可访问。脚本同时检查文件和运行中的代理配置。

以下是参数示例，版本名和端口需按实际发布调整：

```sh
python3 /opt/gpt-auth-bridge/releases/release-id/scripts/deploy-release.py \
  --release-dir /opt/gpt-auth-bridge/releases/release-id \
  --env-file /opt/gpt-auth-bridge/production.env \
  --previous-port 9205 --port 9206 \
  --public-url https://sub2.example.com
```

流程会从 `compose.prod.yaml` 生成权限为 `0600` 的发布配置，构建新镜像并在独立端口启动。它验证 Docker 实际 `Init`、内存/CPU/PID 限制、健康状态、20 个孤儿进程的回收，以及页面文件的 SHA-256。随后验证并重载 Caddy，检查公网 `/api/ready` 返回的 `release` 标识和页面文件，防止把旧版本的健康响应当成发布成功。

切换后，最多等待 300 秒让旧实例的请求、任务和浏览器队列清空，再更新 `current` 并关闭旧实例的自动重启、停止容器。`--drain-timeout` 可调整等待上限。流量切换或排空验证失败会先恢复旧路由，再停用候选容器；回滚失败时保留两个实例并报告错误。发现不明归属的运行中旧容器会在发布前退出，避免误停其他工作负载。

新版本已提交但旧实例停用失败时，命令会返回失败且保留新版本服务；用相同参数加 `--resume-cleanup` 继续验证和收尾。停止的旧容器和源码保留供回滚，不会自动删除数据或镜像。部署记录在版本目录的 `deployment.json`，解析后的 `compose.release.json` 可能包含凭据，不得提交到 Git 或公开分享。发布锁防止此脚本并行切换，同一服务的其他发布工具也必须遵守该锁或停用。

隔离的测试环境可通过 `--project` 使用不同的容器/镜像命名空间，并通过 `--caddy-container`、`--caddyfile`、`--caddy-admin` 指定独立代理；勿与生产环境复用端口、目录或命名空间。

发布事务的回归测试包含在 `npm test` 中。Linux Docker 主机还可运行真实演练（先准备应用与 Caddy 镜像）：

```sh
python3 tests/deployment-smoke.py --image gpt-auth-bridge:local --caddy-image caddy:local
```

演练使用随机容器名称、临时目录和独立代理端口，覆盖两种 init 启动方式、发布成功、旧实例停用、收尾重试，以及公网文件校验失败后的回滚。结束后删除本次创建的测试容器和网络，失败时保留临时目录中的诊断日志。

从旧版本迁移数据时仅清理本项目明确不再使用的 runtime 目录及旧数据卷。新版本不会加载或自动删除其他部署的旧数据卷。反向代理应关闭请求体、响应体及账号数据日志。
