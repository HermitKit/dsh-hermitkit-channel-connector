# @hermitkit/dsh-hermitkit-channel-connector

DeepSeek Harness（DSH）的 Channel Connector。插件使用 `@hermitkit/hermitkit-channel-sdk`，一个频道账号绑定一次，再通过协议 `sessionId` 将消息路由到多个可启用的 DSH 本地会话。

## 已实现功能

- 在 DSH Web 侧栏“插件”中，打开本插件的详情页即可绑定账号并查看全部普通会话。
- 优先显示 DSH 会话标题；没有标题时显示“工作区 · 创建时间”，不使用 `sessionId` 作为标题；已归档会话不会展示。
- 设置页可直接创建 DSH 会话；频道账号绑定是独立的账号级操作。
- 设置页以持久化绑定关系显示账号状态；监听进程状态不会被当作账号的实时在线状态。
- 每个会话行有一个 checkbox，选中调用 `enableSessionId(localSessionId)`，取消选中调用 `disableSessionId(localSessionId)`。
- 登录成功后自动持久化绑定，不需要再点击保存。
- 绑定后自动启用并全量同步全部普通会话，绑定页显示“同步会话中（a/b）”；之后每 10 秒按各会话独立的毫秒时间戳增量上传。
- DSH 新建普通会话默认启用；手动停用的会话不会被定时任务重新启用。
- 小程序 `list_session` 同时返回模型目录、每个模型的思考等级，以及会话当前配置；全部纳入 SDK 的 `digest`。新建请求可传 `model`、`reasoning_level`，省略时使用 DSH 默认配置。模型 ID 使用 URI 编码后的 `供应商/模型`，以列表返回的 ID 为准；选择写入原生 `model/selection`，会话恢复后继续使用，不被全局默认覆盖。
- `set_model` 可更新已绑定会话的模型与思考等级，仅作用于目标会话，保留全局默认配置。新选择持久化后返回，后续模型请求生效。
- 每个频道账号只有一个长轮询监听；DSH 重启后自动恢复，并由 SDK 恢复各本地会话的协议映射。
- 入站文本和图片进入绑定会话；语音、视频和文件以带类型及路径的文本块交给 Agent。
- Agent 的 `reasoning-delta` 使用 `thinking` 节点流式转发。
- Agent 的 `text-delta` 使用 `result` 节点流式转发。
- 工具调用转成 tool 节点，转发具体调用参数和结果文本；结果摘要同时包含执行命令/调用参数，单条结果超过 8000 字符时截断。
- 流式发送失败时，通过 HTTP 补发尚未保存成功的工具结果、思考和正文，并携带原流的 `root_id`，保持同轮消息的分组；流创建失败时按无流消息发送。
- 支持小程序设置“下次任务结束后提醒我”：整轮回复发送完成后触发提醒，普通文本和成功的流式降级也支持；取消或发送失败不会触发。
- 同时支持多个 DSH 会话、联系人和排队中的 Agent turn；一个频道账号可接收网关投递的多个发送人的消息。

## 环境要求

- 插件要求 Node.js `>=22.19`，运行时还需满足所用 DSH 版本的 Node.js 要求。源码构建使用 Node.js 24 验证。
- 可运行的 DSH `0.2.0`～`0.2.3` Web profile（含 alpha、RC 等预发布版本）；`engines.dsh` 和 DSH peer dependencies 均声明此范围，开发依赖固定为 `0.2.3-alpha.2`。已验证 `0.2.0-rc.2`、`0.2.1-rc.2`、`0.2.2-rc.5` 和 `0.2.3-alpha.2`。
- 当前开发版将 SDK 固定到 [群消息适配提交](https://github.com/HermitKit/hermitkit-channel-sdk/commit/f3c1c74c5d866995f60ec92268f5069e37e849c5)，安装时需允许此 SDK 执行构建。发布插件前须切换到包含该提交的正式 npm 版本并更新锁文件。

## 安装与构建

```bash
npm ci
npm run check
```

`npm run check` 会依次执行 Host 类型检查、Client 类型检查、单元测试和完整构建。浏览器 bundle 输出到 `lib/client.js`，Host ESM 和声明文件输出到 `lib/`。

开发构建通过 npm 和 pnpm 的 overrides 统一使用 Zod `4.6.7`，使插件和 DSH storage domain 使用同一版本的 schema。

## 开发运行

先构建插件：

```bash
npm run build
```

在已构建的 DSH 仓库中安装本地插件，再使用开发 overlay 启动 Web profile。本地当前适配版本为 `dsh-v0.2.3-alpha.2`，旧版 DSH 也可安装同一插件：

```bash
pnpm dsh plugin --profile web add link:../dsh-hermitkit-channel-connector
pnpm dsh --profile web --patch ../dsh-hermitkit-channel-connector/cordis.dev.yml
```

`link:` 让 DSH 加载本地插件。插件修改后重新构建，浏览器端修改可只执行 `npm run build:client`。重新启动 DSH Web 以加载新的 Host 代码。

## 安装到 DSH profile

本包声明了 `dsh.bundle.patch`。DSH 安装时会通过 `cordis.patch.yml` 加载 HermitKit 节点。以下命令安装已发布的 npm 版本。

```bash
pnpm dsh plugin --profile web add @hermitkit/dsh-hermitkit-channel-connector
```

重启 DSH Web，打开侧栏“插件”（Plugins），选择已安装的 `@hermitkit/dsh-hermitkit-channel-connector`（发布安装时显示对应的 npm 包名），即可在插件详情页看到“HermitKit绑定”卡片。

## 绑定流程

1. 在侧栏“插件”中打开 HermitKit 插件的详情页。
2. 点击“绑定账号”，使用 HermitKit 小程序扫描二维码并确认。
3. 如果小程序显示数字配对码，在设置卡中输入并提交。
4. 绑定保存后立即结束二维码状态，页面独立轮询绑定状态，不等待会话列表读取或旧监听结束。监听启动后显示“同步会话中（a/b）”，等待所有普通会话自动启用并完成历史上传。
5. 需要停用某个会话时取消勾选。
6. 已绑定时只显示“重新绑定账号”按钮。点击后先通知服务端解绑，清除旧的本地绑定并停止同步，再显示新二维码。通知失败时弹窗提供“取消 / 重试 / 强制解绑”：取消保留原绑定，重试成功后继续扫码绑定，强制解绑跳过通知、清除本地绑定后继续扫码绑定。强制解绑后服务端状态可能仍未更新；DSH 聊天记录和 SDK 会话映射会保留。正常退出和重启不会触发解绑。

首次同步结束后，如有会话未成功，页面仅提示“xx 个会话同步未成功，稍后会自动重试。”，5 秒后自动消失。后续重试在后台进行，不再重复展示首次同步进度或错误详情；重新绑定后重新展示进度。

插件运行时不向终端输出扫码状态、心跳、同步检查或异常告警。诊断信息写入 SDK 日志文件，默认位于系统临时目录的 `hermitkit-channel-sdk-YYYY-MM-DD.log`，可通过 `HERMITKIT_LOG_DIR` 调整目录。

入站路由固定为：

```text
channel accountId + protocol sessionId → DSH localSessionId
```

插件和 SDK 接收网关投递的普通消息和控制命令，不再按绑定用户过滤发送人。请在网关限制可访问 bot、会话和控制命令的用户。绑定关系仍用于心跳、解绑和阻止旧实例继续发送。

回复使用触发本轮的 `from`、`sessionId`、`groupId` 和 `contextToken`。群聊原样回传 `msg.group_id`，私聊省略。缺少 `context_token` 时不补用其他消息的值。插件和 SDK 都不缓存或持久化它。不同群需要独立对话时应使用不同的协议会话 ID。

## 自动历史同步

每个会话单独保存同步时间 `x`，以毫秒时间戳保存在 `hermitkit_channel` storage domain 的 `historySyncSessions[localSessionId].lastSyncTime` 中。新绑定先自动启用全部普通会话；没有同步时间的已启用会话先全量上传。重新绑定会清空全部会话的同步进度，重启则沿用各会话已保存的时间。全局 `x` 已删除，不读取或迁移旧的全局进度；首次运行此版本时会重新执行全量同步。

每 10 秒检查已启用会话，使用该会话自己的 `x` 判断更新时间 `y > x`，仅上传其中发生时间大于 `x` 的消息。DSH 的列表更新时间只反映最近一次用户输入，因此插件同时记录助手输出及其他会话事件；重启后会先检查一次全部已启用会话，补传停机期间的消息。已归档会话、子 Agent 会话及手动停用的会话不参与自动同步，会话列表分别显示各自最近同步时间。

SDK 启动时立即上报和查询一次心跳，之后每 3 秒调用 `WeClawBeat` 上报 bot 心跳，每 2 秒调用 `WeClawGetLastBeat` 查询绑定用户的心跳。小程序在前台每 3 秒以用户登录态调用 `WeClawBeat`。插件把绑定用户的 `userId` 显式传给 SDK；`client.lastSyncHeartbeatAt` 仅使用查询回包中的服务端毫秒时间戳，任何 `cmd_session`（包括 `sync_heat`）均不再刷新该值。

没有用户心跳记录时清空该值；查询失败保留上一次成功时间，让它自然过期。没有心跳或最近一次心跳距今已超过 60 秒时，跳过整个定时同步轮次，不扫描会话、不上传、不推进同步时间；查到新的有效心跳后在下一个 10 秒周期恢复。绑定或重启时立即执行的首次同步、小程序主动发起的 `sync_msgs` 不受此限制；已经开始的同步轮次会正常完成。停止或重新绑定会取消旧心跳定时器和在途请求，并清空缓存。

首次全量和后续增量同步均最多并发处理 15 个会话，每批最多 40 条消息，同一会话内的消息批次按顺序上传，进度按已成功完成的会话计数。每轮以扫描开始前一毫秒为时间上界；某个会话全部批次上传成功后立即保存该会话的新 `x`，不等待其他会话。上传或保存失败只保留该会话原有的 `x`，下一轮单独重试，成功会话无需重复上传。扫描期间产生的消息留到下一轮；重试使用相同 `client_id` 去重；10 秒定时检查不会重叠启动多轮同步。正在生成的助手回复延后到该轮结束后上传；待完成回复的 `client_id` 与该会话的同步时间一起保存为 `pendingReplies`，完成后即使原始发生时间早于该会话的 `x` 也会补传，消息时间不改写。

小程序发送的 `sync_msgs` 继续全量同步指定会话，不受自动同步时间 `x` 过滤，也不更新自动同步进度。DSH 新建会话通过 `agent/created` hook 调用 SDK 已有的 `enableSessionId()`；恢复旧会话时保留 SDK 保存的启停状态，定时增量任务只检查已启用会话。小程序创建的会话优先使用请求指定的协议 `session_id`，自动启用不会抢先生成其他 ID。

## 消息 ID 与重绑

插件生成的消息 ID 为 `dsh:{scope}:{DSH消息ID}`。`scope` 是 `JSON.stringify([userId, botAccountId, protocolSessionId])` 的 SHA-256 摘要前 32 个十六进制字符；账号使用 SDK 规范化后的 ID。摘要不包含登录时间，同一用户、bot 和协议会话重试或重新登录时保持稳定，任何一个身份变化都会隔离消息 ID。

入站原生消息的 ID 映射保存在 `stateDir/dsh-inbound-client-ids/{scope}/{localSessionId}.json`，文件格式为 v2。历史上传只复用当前 scope 记录的原始 `client_id`；其他绑定中的消息使用当前 scope 生成 ID。助手实时回复、历史导出、自动同步、小程序全量同步及 Debug 上传使用同一规则，回复尚未结束时保存的待补传 ID 也遵循该规则。

旧版 v1 缓存没有 bot/session 归属，文件保留但不读入新 scope。旧全局同步进度不再使用，已有会话首次运行本版时会全量上传。重绑会清空各会话的 `x` 并全量同步。对已有旧格式数据的同一 bot/session 全量重传，ID 格式变化可能产生一次性重复；使用相同 scope 的上传及后续重试使用稳定的新 ID。

## 流式映射

DSH 提供增量 chunk，SDK 的 `sendThinking` 和 `sendResult` 接受累计快照。Connector 会进行累积：

```text
reasoning-delta: 分, 析, 中
sendThinking:   分, 分析, 分析中

text-delta:     答, 案
sendResult:     答, 答案
```

从思考切换到回答时先执行：

```ts
await stream.sendThinking(fullThinking, { end: true });
await stream.sendResult(fullAnswer, { end: true });
```

因此客户端会保留独立的 thinking 和 result 节点，思考内容不会被最终回答覆盖，也不会混入最终 TEXT。

## 配置

```yaml
config:
  baseUrl: https://hermitkit.weixin.qq.com
  appBaseUrl: https://hermitkit.weixin.qq.com
  turnTimeoutMs: 600000
  loginTimeoutMs: 480000
  stateDir: ""
  botAgent: DSHHermitKit/0.3.10
  showDebug: false
```

- `baseUrl`：频道 API 地址。插件会显式传给所有 SDK Client，优先于账号状态文件里保存的地址。
- `appBaseUrl`：HermitKit AppSvr 网关，与小程序相同，用于上传聊天记录和任务完成通知，其余接口仍走 `baseUrl`。
- `turnTimeoutMs`：一轮 Agent 请求的最长等待时间，单位毫秒。
- `loginTimeoutMs`：一次二维码登录流程的最长时间，单位毫秒。
- `stateDir`：SDK 的状态目录。空字符串使用 SDK 默认目录 `~/.hermitkit`。
- `botAgent`：发送给频道服务的可观测客户端标识，不参与认证和路由。
- `showDebug` 控制“HermitKit Debug”页面和对应的 Host 接口，默认关闭。开发配置下将 `DSH_HERMITKIT_DEBUG` 设为 `1`、`true` 或 `yes` 即可开启。
  Debug 页面可读取会话和模型目录，选择模型、思考等级，填充 `create_session` 或 `set_model` 命令后注入 SDK；成功后自动刷新列表。支持填充带 `digest` 的列表请求，返回摘要相同时保留模型选项。
  Debug 页面的「控制会话 Debug」可填充并注入 `sync_msgs`，走与小程序下发完全相同的 SDK 处理路径，
  等后台上传结束后同时展示 `start` 和 `finish` 两条响应（响应被拦截，上传是真实请求）。
  「历史同步 Debug」可填写协议 `session_id`，直接导出对应 DSH 会话并调用
  `importHistoryMsgs` 上传，结果区显示每批的条数、大小、耗时、errcode 及消息预览。勾选「只生成 curl」会输出包含会话消息的重放模板，执行前需要替换其中的 `<bot-token>`。

历史消息由 SDK 按 `JSON → gzip → Base64` 编码后上传。上传诊断显示请求摘要，curl 模板保留相同的编码格式。

开发调试时可以这样启动：

```bash
DSH_HERMITKIT_DEBUG=1 pnpm dsh --profile web --patch ../dsh-hermitkit-channel-connector/cordis.dev.yml
```

频道账号只绑定一次，绑定关系保存在 DSH 的 `hermitkit_channel` storage domain 中；使用默认 JSON 后端时，文件为 `$DSH_HOME/storages/hermitkit_channel.json`。每个 DSH 会话是否启用由 SDK 按账号保存的 `localSessionId -> sessionId` 映射决定，设置页的 checkbox 会分别调用 `enableSessionId` 和 `disableSessionId`。账号 token、设备 ID、游标及上下文令牌由 SDK 保存在 `stateDir`。

从旧版 DSH 升级时，插件首次启动会自动导入 `$DSH_HOME/settings.yaml` 中的 `hermitkit.binding`。DSH 已将该文件重命名为 `settings.yaml.imported` 时，插件也能读取。旧版 `hermitkit.bindings` 映射会取 `boundAt` 最新的账号。迁移成功后只读写 storage domain，解绑后重启不会再次导入旧绑定。请同时保留原 SDK 状态目录，使已有凭据和会话映射继续可用。

从旧产品名升级时，先停止旧插件，再将 DSH Settings 原命名空间下的绑定配置迁入 `hermitkit`，并按 SDK 的状态目录说明迁移账号子目录。状态根目录中的 `dsh-inbound-client-ids` 也应完整保留；只有带 scope 的 v2 缓存会继续复用入站 `client_id`。同时更新插件包名、配置项 ID（`hermitkit-channel`）和环境变量；未迁移的旧绑定和凭据不会自动加载。

## 主要源码

- `src/index.ts`：插件配置、持久化绑定及生命周期组装。
- `src/binding-store.ts`：DSH storage domain 读写和旧 Settings 绑定迁移。
- `src/session-catalog.ts`：完整会话目录和可读标题。
- `src/history-sync.ts`：各会话独立的同步时间、首次全量进度和 10 秒增量任务。
- `src/message-client-id.ts`：绑定 scope 与实时、历史消息的共享 ID 规则。
- `src/login-manager.ts`：账号级二维码及验证码登录状态机。
- `src/runtime-manager.ts`：单账号监听、DSH session provider 和消息路由。
- `src/dsh-adapter.ts`：入站内容、Agent resume 及相关 turn 收集。
- `src/outbound-stream.ts`：thinking/result/tool 流式映射与降级。
- `src/hermitkit-rpc.ts`：通过受 Connection 鉴权的 `/api/hermitkit` 路由提供 Host RPC。
- `src/client/index.tsx`：DSH 插件详情页的绑定卡和 Debug 设置页。
