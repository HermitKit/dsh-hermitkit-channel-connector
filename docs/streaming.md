# 流式发送

`src/outbound-stream.ts` 将 DSH 增量事件累计为完整快照，通过 `buffered: true` 立即交给 SDK。40 Unicode 字符／100 毫秒分片、最多 10 片合包和单个在途请求都由 SDK 管理，插件不再维护发送定时器。

插件继续按 DSH 步骤和节点顺序转发思考、正文及工具事件。`{ end: true }`、`persistItem()`、`end()` 等待实际发送完成，后台错误在后续调用或结束屏障报出。原生历史 clientid 和 `persist: "manual"` 保持一致；失败先中止 SDK，再按尚未成功持久化的原生消息回退 HTTP。

SDK 客户端停止会中止活动流；初始化迟到且绑定已失效的流在发送前中止。开发使用相邻最新 SDK 的 `HermitKitClient`、`createHermitKitClient` 等导出，不使用旧的 `Weixin*` 名称。pnpm 的 `file:` 依赖可能是已安装的副本，SDK 重新构建后需在插件目录执行 `pnpm install --offline --frozen-lockfile --ignore-scripts` 刷新，再重新构建和启动宿主。

整轮结束由 `AgentBridge.handle()` 统一上报：收到 DSH `turn/end` 结果并等待 `OutboundTurn.complete()` 完成全部流输出、持久化或 HTTP 兜底后，调用一次 SDK 的 `completeTurn(to, { sessionId })`。单个文本节点、工具或流结束都不会提前触发任务通知。Agent 返回错误但最终错误回复已交付也会标记完成；`aborted`、绑定已替换、最终发送失败，或尚未确认 Agent 已结束的超时均不触发。完成上报自身抛错只记录诊断，不再补发一条错误回复。

运行时桥接将结束调用交给当前绑定的 SDK，并检查目标会话仍然启用。Debug 的捕获客户端不触发真实通知。SDK 负责解析 `cmd_session / tasknotify`、匹配 ticket、发送鉴权请求及后台重试，插件不另行调用通知 HTTP 接口。

插件使用 `package.json` 中固定的 SDK 版本。`npm run verify:sdk-release` 会核对已安装的 SDK 是否支持 `buffered` 和 `completeTurn()`。

`src/outbound-wire.test.ts` 使用真实 SDK 和本地 HTTP／WebSocket，验证请求被阻塞时继续入队、分片和合包、序号、结束等待、短文本定时发送，以及重试失败后的原生 ID 回退。

`src/agent-bridge.test.ts` 验证整轮完成上报的时机、流式与文本兜底、错误回复、取消、绑定切换和发送失败；`src/dsh-runtime.test.ts` 验证真实 DSH 回合结束后，运行时桥接调用 SDK 的统一结束接口。
