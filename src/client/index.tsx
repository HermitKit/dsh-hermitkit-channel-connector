import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { ConnectionHandle, RpcResult } from "@deepseek-ai/dsh-client-connection/client";
import type {} from "@deepseek-ai/dsh-client-ui-plugin-manager/client";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type { HermitKitHistorySyncStatus } from "../types.js";
import { readDebugModelSnapshot, type DebugModelSnapshot } from "./debug-models.js";

const RPC_CHANNEL = "/api";
const PACKAGE_NAME = "@hermitkit/dsh-hermitkit-channel-connector";

type Phase = "idle" | "starting" | "qr" | "scanned" | "verify-code" | "online" | "offline" | "expired" | "error";

interface AccountStatus {
  readonly phase: Phase;
  readonly qrImage?: string;
  readonly qrUrl?: string;
  readonly verifyRetry?: boolean;
  readonly accountId?: string;
  readonly userId?: string;
  readonly boundAt?: number;
  readonly error?: string;
  readonly lastInboundAt?: number;
  readonly historySync?: HermitKitHistorySyncStatus;
}

interface SessionStatus extends AccountStatus {
  readonly sessionId: string;
  readonly enabled: boolean;
}

interface SessionView {
  readonly id: string;
  readonly title: string;
  readonly workspace: string;
  readonly createdAt: number;
  readonly live: boolean;
  readonly persisted: boolean;
  readonly status: SessionStatus;
}

interface ConnectorSnapshot {
  readonly account: AccountStatus;
  readonly sessions: readonly SessionView[];
}

interface DebugOutboundMessage {
  readonly to: string;
  readonly text: string;
  readonly sessionId: string;
  readonly contextToken?: string;
}

interface DebugControlResult {
  readonly handled: boolean;
  readonly outbound: readonly DebugOutboundMessage[];
}

interface MessageDebugOutbound {
  readonly kind: "text" | "stream";
  readonly action: string;
  readonly to: string;
  readonly sessionId: string;
  readonly contextToken?: string;
  readonly text?: string;
  readonly end?: boolean;
  readonly clientId?: string;
}

interface MessageDebugResult {
  readonly localSessionId: string;
  readonly outbound: readonly MessageDebugOutbound[];
}

interface MessageDebugStart {
  readonly debugId: string;
  readonly localSessionId: string;
  readonly cursor: number;
}

interface MessageDebugPoll {
  readonly debugId: string;
  readonly localSessionId: string;
  readonly cursor: number;
  readonly done: boolean;
  readonly outbound: readonly MessageDebugOutbound[];
  readonly error?: string;
}

interface HistorySyncHttp {
  readonly method: string;
  readonly url: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestBytes: number;
  readonly requestBodyPreview: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly status?: number;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly responseBody?: string;
  readonly error?: string;
}

interface HistorySyncBatch {
  readonly index: number;
  readonly count: number;
  readonly bytes: number;
  readonly firstClientId: string;
  readonly lastClientId: string;
  readonly durationMs: number;
  readonly errcode?: number;
  readonly error?: string;
  readonly http?: HistorySyncHttp;
  readonly curl?: string;
}

interface HistorySyncPreview {
  readonly clientId: string;
  readonly messageType: number;
  readonly createTimeMs: number;
  readonly itemTypes: readonly number[];
  readonly text: string;
}

interface HistorySyncResult {
  readonly sessionId: string;
  readonly localSessionId: string;
  readonly exported: number;
  readonly userMessages: number;
  readonly botMessages: number;
  readonly totalBytes: number;
  readonly exportDurationMs: number;
  readonly batches: readonly HistorySyncBatch[];
  readonly success: boolean;
  readonly dryRun: boolean;
  readonly preview: readonly HistorySyncPreview[];
}

interface HermitKitRemote {
  sessions(): Promise<RpcResult<ConnectorSnapshot>>;
  createSession(): Promise<RpcResult<string>>;
  status(): Promise<RpcResult<AccountStatus>>;
  begin(): Promise<RpcResult<AccountStatus>>;
  verify(code: string): Promise<RpcResult<AccountStatus>>;
  unbind(): Promise<RpcResult<AccountStatus>>;
  forceUnbind(): Promise<RpcResult<AccountStatus>>;
  enable(sessionId: string): Promise<RpcResult<SessionStatus>>;
  disable(sessionId: string): Promise<RpcResult<SessionStatus>>;
  debugControl(from: string, text: string, contextToken?: string): Promise<RpcResult<DebugControlResult>>;
  debugMessage(from: string, sessionId: string, text: string, contextToken?: string): Promise<RpcResult<MessageDebugResult>>;
  debugMessageStart(from: string, sessionId: string, text: string, contextToken?: string): Promise<RpcResult<MessageDebugStart>>;
  debugMessagePoll(debugId: string, cursor: number): Promise<RpcResult<MessageDebugPoll>>;
  debugSyncHistory(sessionId: string, dryRun: boolean): Promise<RpcResult<HistorySyncResult>>;
}

function HermitKitSettingsCard({ remote }: { readonly remote: HermitKitRemote }): React.JSX.Element {
  const [account, setAccount] = useState<AccountStatus>({ phase: "idle" });
  const [sessions, setSessions] = useState<readonly SessionView[]>([]);
  const [bindingVisible, setBindingVisible] = useState(false);
  const [sessionsOpen, setSessionsOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [verifyCode, setVerifyCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [unbindError, setUnbindError] = useState<string>();
  const accountRevision = useRef(0);
  const accountOperationInFlight = useRef(false);
  const refreshingSessions = useRef(false);

  const filtered = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return sessions;
    return sessions.filter((session) => `${session.title} ${session.workspace}`.toLocaleLowerCase().includes(needle));
  }, [query, sessions]);

  const refresh = useCallback(async (): Promise<void> => {
    if (refreshingSessions.current) return;
    refreshingSessions.current = true;
    try {
      const response = await remote.sessions();
      if (!response.ok) throw new Error(response.error.message);
      setSessions(response.value.sessions);
    } finally {
      refreshingSessions.current = false;
    }
  }, [remote]);

  const createSession = async (): Promise<void> => {
    setBusy(true);
    setFailed(false);
    setMessage(undefined);
    try {
      const response = await remote.createSession();
      if (!response.ok) throw new Error(response.error.message);
      setQuery("");
      setSessionsOpen(true);
      setMessage(account.accountId ? "会话已创建，将自动启用并同步。" : "会话已创建，绑定账号后会自动启用并同步。");
      await refresh();
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "创建 DSH 会话失败。");
      await refresh().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    let active = true;
    let pending = false;
    const refreshAccount = async (): Promise<void> => {
      if (pending || accountOperationInFlight.current) return;
      pending = true;
      const revision = accountRevision.current;
      try {
        const response = await remote.status();
        if (!active || accountOperationInFlight.current || revision !== accountRevision.current) return;
        if (!response.ok) throw new Error(response.error.message);
        setAccount(response.value);
        setBindingVisible(isBindingPhase(response.value.phase));
      } finally {
        pending = false;
      }
    };
    void refreshAccount().catch((error: unknown) => {
      if (!active) return;
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "无法读取绑定状态。");
    });
    const timer = setInterval(() => { void refreshAccount().catch(() => undefined); }, 2_000);
    return () => { active = false; clearInterval(timer); };
  }, [remote]);

  useEffect(() => {
    void refresh().catch((error: unknown) => {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "无法读取会话列表。");
    });
    const timer = setInterval(() => {
      void refresh().catch(() => undefined);
    }, 2_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const runAccountOperation = async (operation: "begin" | "verify" | "retry_rebind" | "force_rebind"): Promise<void> => {
    if (accountOperationInFlight.current) return;
    accountOperationInFlight.current = true;
    accountRevision.current += 1;
    setBusy(true);
    setFailed(false);
    setMessage(undefined);
    let receivedResponse = false;
    let stage: "begin" | "verify" | "unbind" | "force_unbind" = operation === "verify" ? "verify" : "begin";
    try {
      const needsUnbind = operation === "retry_rebind" || operation === "force_rebind"
        || (operation === "begin" && account.accountId !== undefined);
      if (needsUnbind) {
        stage = operation === "force_rebind" ? "force_unbind" : "unbind";
        const response = stage === "force_unbind" ? await remote.forceUnbind() : await remote.unbind();
        receivedResponse = true;
        accountRevision.current += 1;
        if (!response.ok) {
          if (stage === "unbind" && isRecord(response.error.details)
            && response.error.details.reason === "logout_notification_failed") {
            setUnbindError(response.error.message);
            return;
          }
          throw new Error(response.error.message);
        }
        setAccount(response.value);
        setBindingVisible(false);
        setUnbindError(undefined);
      }

      stage = operation === "verify" ? "verify" : "begin";
      receivedResponse = false;
      if (stage === "begin") {
        setAccount({ phase: "starting" });
        setBindingVisible(true);
      }
      const response = stage === "verify" ? await remote.verify(verifyCode.trim()) : await remote.begin();
      receivedResponse = true;
      accountRevision.current += 1;
      if (!response.ok) throw new Error(response.error.message);
      setAccount(response.value);
      if (operation === "verify") setVerifyCode("");
      if (operation === "verify" && (response.value.phase === "online" || response.value.phase === "offline")) {
        setBindingVisible(false);
      }
      setMessage(operation === "verify" ? "验证码已提交。" : "请使用 HermitKit 小程序扫描二维码并确认。 ");
      void refresh().catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : "频道操作失败。";
      setFailed(true);
      setMessage(message);
      if (stage === "unbind" && !receivedResponse) setUnbindError(message);
    } finally {
      accountOperationInFlight.current = false;
      setBusy(false);
    }
  };

  const toggleSession = async (session: SessionView, enabled: boolean): Promise<void> => {
    setBusy(true);
    setFailed(false);
    setMessage(undefined);
    try {
      const response = enabled ? await remote.enable(session.id) : await remote.disable(session.id);
      if (!response.ok) throw new Error(response.error.message);
      setMessage(enabled ? `已启用“${session.title}”。` : `已停用“${session.title}”。`);
      await refresh();
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "切换会话状态失败。");
    } finally {
      setBusy(false);
    }
  };

  const enabledCount = sessions.filter((session) => session.status.enabled).length;
  const accountBound = account.accountId !== undefined;
  return <section className="dwc-card" aria-label="HermitKit绑定">
    <section className="dwc-account" aria-live="polite">
      <header className="dwc-account-head">
        <div className="dwc-detail-title">
          <div><strong>HermitKit绑定</strong><small>{accountBound ? `${enabledCount} 个 DSH 会话已启用，新建会话会自动启用` : "绑定后自动同步所有会话，新建会话默认启用"}</small></div>
        </div>
        <div className="dwc-account-actions">
          <span className={`dwc-badge ${accountStatusClass(account)}`}>{accountBound ? "已绑定" : phaseLabel(account.phase)}</span>
          <button type="button" className="dwc-primary" disabled={busy} onClick={() => void runAccountOperation("begin")}>{busy ? "处理中…" : accountBound ? "重新绑定账号" : "绑定账号"}</button>
        </div>
      </header>
      {accountBound && <InitialHistorySyncNotice
        key={JSON.stringify([account.accountId, account.userId, account.boundAt])}
        sync={account.historySync}
      />}
      {bindingVisible && <div className="dwc-bind-panel">
        {account.phase === "starting" && <div className="dwc-notice">正在生成二维码…</div>}
        {account.phase === "qr" && <div className="dwc-qr">
          {account.qrImage ? <img src={account.qrImage} alt="HermitKit绑定二维码" /> : <span>正在生成二维码…</span>}
          <p>使用 HermitKit 小程序扫码，并在小程序中确认授权。</p>
          {account.qrUrl && <a href={account.qrUrl} target="_blank" rel="noreferrer">二维码无法识别？打开备用链接</a>}
        </div>}
        {account.phase === "scanned" && <div className="dwc-notice">已扫码，请在 HermitKit 小程序中确认。</div>}
        {account.phase === "verify-code" && <label className="dwc-field"><span>{account.verifyRetry ? "验证码不正确，请重新输入" : "输入 HermitKit 小程序显示的数字"}</span><input inputMode="numeric" maxLength={16} value={verifyCode} onChange={(event) => setVerifyCode(event.currentTarget.value)} /></label>}
        {account.error && <div className="dwc-error" role="alert">{account.error}</div>}
        <footer className="dwc-actions">
          <span className={failed ? "dwc-message dwc-error" : "dwc-message"}>{message}</span>
          {account.phase === "verify-code" && <button type="button" className="dwc-secondary" disabled={busy || !/^\d{1,16}$/u.test(verifyCode.trim())} onClick={() => void runAccountOperation("verify")}>提交验证码</button>}
        </footer>
      </div>}
      {!bindingVisible && account.error && <div className="dwc-error" role="alert">{account.error}</div>}
      {!bindingVisible && (account.phase === "online" || account.phase === "offline") && account.accountId && <div className="dwc-meta">
        <span>账号：{account.accountId}</span>
        {account.userId && <span>授权用户：{account.userId}</span>}
        <span>最近入站：{account.lastInboundAt === undefined ? "暂无" : formatTime(account.lastInboundAt)}</span>
      </div>}
      {!bindingVisible && message && <div className={failed ? "dwc-message dwc-error" : "dwc-message"}>{message}</div>}
    </section>
    {unbindError !== undefined && <UnbindFailureDialog
      error={unbindError}
      operationError={failed ? message : undefined}
      busy={busy}
      onCancel={() => { setUnbindError(undefined); setFailed(false); setMessage(undefined); }}
      onRetry={() => void runAccountOperation("retry_rebind")}
      onForce={() => void runAccountOperation("force_rebind")}
    />}
    <details className="dwc-sessions-panel" open={sessionsOpen} onToggle={(event) => setSessionsOpen(event.currentTarget.open)}>
      <summary className="dwc-sessions-summary">
        <span className="dwc-sessions-summary-copy"><strong>DSH 会话</strong><small>{sessions.length === 0 ? "暂无会话" : `${sessions.length} 个会话，${enabledCount} 个已启用`}</small></span>
        <span className="dwc-chevron" aria-hidden="true" />
      </summary>
      <div className="dwc-sessions-body">
        <div className="dwc-session-tools">
          <label className="dwc-search"><span>搜索会话</span><input value={query} placeholder="按标题或工作区搜索" onChange={(event) => setQuery(event.currentTarget.value)} /></label>
          <button type="button" className="dwc-create" disabled={busy} onClick={() => void createSession()}>{busy ? "处理中…" : "创建 DSH 会话"}</button>
        </div>
        <div className="dwc-session-list">
          {filtered.map((session) => <div key={session.id} className="dwc-session">
            <span className="dwc-session-copy"><strong>{session.title}</strong><small>{session.workspace} · {formatTime(session.createdAt)}
              {session.status.historySync?.lastSyncTime !== undefined && <> · 最近同步：{formatTime(session.status.historySync.lastSyncTime)}</>}
            </small></span>
            <span className={`dwc-badge ${session.status.enabled ? "dwc-enabled" : "dwc-disabled"}`}>{session.status.enabled ? "已启用" : "未启用"}</span>
            <label className="dwc-toggle" title={accountBound ? "启用或停用此 DSH 会话" : "请先绑定频道账号"}>
              <input
                type="checkbox"
                checked={session.status.enabled}
                disabled={busy || !accountBound}
                onChange={(event) => void toggleSession(session, event.currentTarget.checked)}
              />
              <span aria-hidden="true" />
            </label>
          </div>)}
          {filtered.length === 0 && <div className="dwc-empty">没有匹配的普通会话。</div>}
        </div>
      </div>
    </details>
  </section>;
}

function UnbindFailureDialog({ error, operationError, busy, onCancel, onRetry, onForce }: {
  readonly error: string;
  readonly operationError?: string;
  readonly busy: boolean;
  readonly onCancel: () => void;
  readonly onRetry: () => void;
  readonly onForce: () => void;
}): React.JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog
    ref={dialog}
    className="dwc-unbind-dialog"
    role="alertdialog"
    aria-labelledby={`${id}-title`}
    aria-describedby={`${id}-description`}
    aria-busy={busy}
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel(); }}
  >
    <h2 id={`${id}-title`}>通知服务端解绑失败</h2>
    <p id={`${id}-description`}>当前账号仍保持绑定。重试成功或强制解绑后，将继续显示绑定二维码。强制解绑只清除本地绑定，服务端解绑状态可能仍未更新。</p>
    <p className="dwc-unbind-detail">{error}</p>
    {operationError && operationError !== error && <p className="dwc-error" role="alert">{operationError}</p>}
    <footer className="dwc-unbind-actions">
      <button type="button" className="dwc-secondary" disabled={busy} onClick={onCancel}>取消</button>
      <button type="button" className="dwc-primary" disabled={busy} onClick={onRetry}>重试</button>
      <button type="button" className="dwc-secondary dwc-force-unbind" disabled={busy} onClick={onForce}>强制解绑</button>
    </footer>
  </dialog>;
}

function InitialHistorySyncNotice({ sync }: { readonly sync?: HermitKitHistorySyncStatus }): React.JSX.Element | null {
  // undefined: waiting for the first round; string: its result; null: dismissed.
  const [result, setResult] = useState<string | null>();

  useEffect(() => {
    if (result !== undefined || sync === undefined || sync.phase === "initial") return;
    if (sync.phase !== "error") {
      setResult(null);
      return;
    }
    const unsuccessful = sync.total - sync.completed;
    setResult(unsuccessful > 0
      ? `${unsuccessful} 个会话同步未成功，稍后会自动重试。`
      : "会话同步暂未完成，稍后会自动重试。");
  }, [sync, result]);

  useEffect(() => {
    if (typeof result !== "string") return;
    const timer = setTimeout(() => setResult(null), 5_000);
    return () => clearTimeout(timer);
  }, [result]);

  if (typeof result === "string") return <div className="dwc-notice" role="status">{result}</div>;
  if (result !== undefined || sync?.phase !== "initial") return null;
  return <div className="dwc-notice" role="status">
    同步会话中（{sync.completed}/{sync.total}）
    <progress aria-label="会话同步进度" max={Math.max(1, sync.total)} value={sync.completed} />
  </div>;
}

type DebugRemote = Pick<HermitKitRemote, "debugControl" | "debugMessageStart" | "debugMessagePoll" | "debugSyncHistory">;

function HermitKitDebugPage({ remote }: { readonly remote: DebugRemote }): React.JSX.Element {
  const [from, setFrom] = useState("debug-user");
  const [contextToken, setContextToken] = useState("");
  const [command, setCommand] = useState('{\n  "action": "list_session"\n}');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [result, setResult] = useState<string>();
  const [messageSessionId, setMessageSessionId] = useState("");
  const [messageText, setMessageText] = useState("请回复这条调试消息，并说明你所在的 session。");
  const [messageBusy, setMessageBusy] = useState(false);
  const [messageError, setMessageError] = useState<string>();
  const [messageResult, setMessageResult] = useState<string>();
  const [syncSessionId, setSyncSessionId] = useState("");
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string>();
  const [syncResult, setSyncResult] = useState<HistorySyncResult>();
  const [syncDryRun, setSyncDryRun] = useState(false);
  const [curlCopied, setCurlCopied] = useState(false);
  const [modelSnapshot, setModelSnapshot] = useState<DebugModelSnapshot>();
  const [selectedModelId, setSelectedModelId] = useState("");
  const [selectedReasoningLevel, setSelectedReasoningLevel] = useState("");
  const [createWorkDir, setCreateWorkDir] = useState("/tmp/hermitkit-debug");
  const selectedModel = modelSnapshot?.modelInfo?.models.find((model) => model.id === selectedModelId);
  const selectedSession = modelSnapshot?.sessions.find((session) => session.sessionid === messageSessionId);

  useEffect(() => {
    if (selectedModelId && !selectedModel) {
      setSelectedModelId("");
      setSelectedReasoningLevel("");
    } else if (selectedReasoningLevel && !selectedModel?.reasoning_levels.includes(selectedReasoningLevel)) {
      setSelectedReasoningLevel("");
    }
  }, [selectedModelId, selectedModel, selectedReasoningLevel]);

  const send = async (override?: string): Promise<void> => {
    const sender = from.trim();
    const text = (override ?? command).trim();
    if (!sender || !text) {
      setError("发送方和控制命令不能为空。");
      setResult(undefined);
      return;
    }
    setBusy(true);
    setError(undefined);
    setResult(undefined);
    try {
      const response = await remote.debugControl(sender, text, contextToken.trim() || undefined);
      if (!response.ok) throw new Error(response.error.message);
      setResult(formatDebugResult(response.value));
      let request: unknown;
      try { request = JSON.parse(text); } catch { request = undefined; }
      const digest = isRecord(request) ? request.digest : undefined;
      let snapshot = modelSnapshot;
      let refreshModels = false;
      for (const outbound of response.value.outbound) {
        let reply: unknown;
        try { reply = JSON.parse(outbound.text); } catch { continue; }
        if (!isRecord(reply)) continue;
        snapshot = readDebugModelSnapshot(reply, digest, snapshot);
        if (typeof reply.ret === "number" && reply.ret !== 0) {
          setError(`${String(reply.action)} 失败（${reply.ret}）：${typeof reply.errmsg === "string" ? reply.errmsg : "未知错误"}`);
        }
        if (reply.action === "list_session_resp" && reply.ret === 0 && snapshot === undefined) {
          setError("摘要匹配，但本地没有对应的完整快照，请点击“读取会话和模型”。");
        }
        if (reply.ret === 0 && (reply.action === "create_session_resp" || reply.action === "set_model_resp")) {
          refreshModels = true;
          if (typeof reply.sessionid === "string") setMessageSessionId(reply.sessionid);
        }
      }
      setModelSnapshot(snapshot);
      if (refreshModels) {
        const refreshed = await remote.debugControl(sender, JSON.stringify({ action: "list_session" }), contextToken.trim() || undefined);
        if (!refreshed.ok) throw new Error(`命令成功，刷新模型列表失败：${refreshed.error.message}`);
        for (const outbound of refreshed.value.outbound) {
          let reply: unknown;
          try { reply = JSON.parse(outbound.text); } catch { continue; }
          if (isRecord(reply)) {
            snapshot = readDebugModelSnapshot(reply, undefined, snapshot);
            if (typeof reply.ret === "number" && reply.ret !== 0) {
              setError(`命令成功，刷新会话列表失败（${reply.ret}）：${typeof reply.errmsg === "string" ? reply.errmsg : "未知错误"}`);
            }
          }
        }
        setModelSnapshot(snapshot);
        setResult(`${formatDebugResult(response.value)}\n\n刷新会话列表：\n${formatDebugResult(refreshed.value)}`);
      }
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "发送控制命令失败。");
    } finally {
      setBusy(false);
    }
  };

  const fillList = (withDigest = false): void => {
    setCommand(JSON.stringify({ action: "list_session",
      ...(withDigest && modelSnapshot?.digest ? { digest: modelSnapshot.digest } : {}) }, null, 2));
    setError(undefined);
    setResult(undefined);
  };

  const fillCreate = (): void => {
    setCommand(JSON.stringify({
      action: "create_session",
      sessionid: `debug-${Date.now()}`,
      work_dir: createWorkDir.trim(),
      ...(selectedModel ? { model: selectedModel.id,
        ...(selectedReasoningLevel ? { reasoning_level: selectedReasoningLevel } : {}) } : {}),
    }, null, 2));
    setError(undefined);
    setResult(undefined);
  };

  const fillSetModel = (): void => {
    if (!selectedModel || !messageSessionId.trim()) {
      setError("请选择目标会话和模型；模型目录可通过“读取会话和模型”获取。");
      return;
    }
    setCommand(JSON.stringify({ action: "set_model", sessionid: messageSessionId.trim(), model: selectedModel.id,
      ...(selectedReasoningLevel ? { reasoning_level: selectedReasoningLevel } : {}) }, null, 2));
    setError(undefined);
    setResult(undefined);
  };

  const readModels = (): void => {
    const text = JSON.stringify({ action: "list_session" }, null, 2);
    setCommand(text);
    void send(text);
  };

  const fillSetAccess = (): void => {
    setCommand(JSON.stringify({
      action: "set_access",
      sessionid: messageSessionId.trim() || "填写协议 sessionid",
      access: 1,
    }, null, 2));
    setError(undefined);
    setResult(undefined);
  };

  const fillSyncMsgs = (): void => {
    setCommand(JSON.stringify({
      action: "sync_msgs",
      sessionid: messageSessionId.trim() || syncSessionId.trim() || "填写协议 sessionid",
    }, null, 2));
    setError(undefined);
    setResult(undefined);
  };

  const sendAgentMessage = async (): Promise<void> => {
    const sender = from.trim();
    const protocolSessionId = messageSessionId.trim();
    const text = messageText.trim();
    if (!sender || !protocolSessionId || !text) {
      setMessageError("发送方、协议 session_id 和消息内容不能为空。");
      setMessageResult(undefined);
      return;
    }
    setMessageBusy(true);
    setMessageError(undefined);
    setMessageResult(undefined);
    try {
      const started = await remote.debugMessageStart(sender, protocolSessionId, text, contextToken.trim() || undefined);
      if (!started.ok) throw new Error(started.error.message);

      let cursor = started.value.cursor;
      let outbound: MessageDebugOutbound[] = [];
      setMessageResult(formatMessageDebugResult({ localSessionId: started.value.localSessionId, outbound }));

      while (true) {
        const response = await remote.debugMessagePoll(started.value.debugId, cursor);
        if (!response.ok) throw new Error(response.error.message);
        cursor = response.value.cursor;
        if (response.value.outbound.length > 0) {
          outbound = [...outbound, ...response.value.outbound];
          setMessageResult(formatMessageDebugResult({
            localSessionId: response.value.localSessionId,
            outbound,
          }));
        }
        if (response.value.error !== undefined) throw new Error(response.value.error);
        if (response.value.done) break;
        await new Promise<void>((resolve) => setTimeout(resolve, 150));
      }
    } catch (reason) {
      setMessageError(reason instanceof Error ? reason.message : "调试消息发送失败。");
    } finally {
      setMessageBusy(false);
    }
  };

  const syncHistory = async (): Promise<void> => {
    const protocolSessionId = syncSessionId.trim();
    if (!protocolSessionId) {
      setSyncError("协议 session_id 不能为空。");
      setSyncResult(undefined);
      return;
    }
    setSyncBusy(true);
    setSyncError(undefined);
    setSyncResult(undefined);
    setCurlCopied(false);
    const started = Date.now();
    try {
      const response = await remote.debugSyncHistory(protocolSessionId, syncDryRun);
      if (!response.ok) throw new Error(response.error.message);
      setSyncResult(response.value);
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : "历史记录上传失败。";
      setSyncError(`${message}（耗时 ${String(Date.now() - started)} ms）`);
    } finally {
      setSyncBusy(false);
    }
  };

  const copyCurl = async (): Promise<void> => {
    if (!syncResult) return;
    const text = syncResult.batches.map((batch) => batch.curl).filter(Boolean).join("\n\n");
    try {
      await navigator.clipboard.writeText(text);
      setCurlCopied(true);
    } catch {
      setSyncError("复制失败，请手动选择结果区中的命令。");
    }
  };

  return <div className="dwc-debug-page">
    <div className="dwc-debug-intro">
      <h3>控制会话 Debug</h3>
      <p>模拟一条进入插件的 <code>cmd_session</code> 消息，并拦截插件准备发往 iLink 的响应。<code>sync_msgs</code> 会真实调用 <code>importHistoryMsgs</code> 上传，等上传结束后一并返回 start 与 finish。</p>
    </div>
    <div className="dwc-debug-presets" aria-label="控制命令示例">
      <button type="button" className="dwc-secondary" disabled={busy} onClick={() => fillList()}>填充 list_session</button>
      <button type="button" className="dwc-secondary" disabled={busy || !modelSnapshot?.digest} onClick={() => fillList(true)}>填充带摘要 list_session</button>
      <button type="button" className="dwc-secondary" disabled={busy} onClick={fillCreate}>填充 create_session</button>
      <button type="button" className="dwc-secondary" disabled={busy} onClick={fillSetModel}>填充 set_model</button>
      <button type="button" className="dwc-secondary" disabled={busy} onClick={fillSetAccess}>填充 set_access</button>
      <button type="button" className="dwc-secondary" disabled={busy} onClick={fillSyncMsgs}>填充 sync_msgs</button>
    </div>
    <div className="dwc-debug-inputs">
      <label className="dwc-debug-field">
        <span>模拟发送方</span>
        <input value={from} spellCheck={false} onChange={(event) => setFrom(event.currentTarget.value)} />
      </label>
      <label className="dwc-debug-field">
        <span>Context Token（可选）</span>
        <input value={contextToken} spellCheck={false} onChange={(event) => setContextToken(event.currentTarget.value)} />
      </label>
    </div>
    <section className="dwc-debug-model-settings">
      <div className="dwc-debug-intro">
        <h3>会话模型与思考等级</h3>
        <p>选择后填充创建或设置模型命令，确认 JSON 后点击注入。设置从后续模型请求生效；默认等级会省略 <code>reasoning_level</code>。</p>
      </div>
      <button type="button" className="dwc-secondary" disabled={busy} onClick={readModels}>读取会话和模型</button>
      <div className="dwc-debug-inputs">
        <label className="dwc-debug-field">
          <span>目标协议 sessionid（设置模型、权限及 Agent 消息共用）</span>
          <input value={messageSessionId} list="dwc-debug-session-ids" placeholder="选择或填写已绑定会话的协议 sessionid" spellCheck={false} disabled={busy} onChange={(event) => setMessageSessionId(event.currentTarget.value)} />
          <datalist id="dwc-debug-session-ids">{modelSnapshot?.sessions.map((session) => <option key={session.sessionid} value={session.sessionid}>{session.desc || "新会话"}</option>)}</datalist>
        </label>
        <label className="dwc-debug-field">
          <span>新建会话工作目录</span>
          <input value={createWorkDir} disabled={busy} spellCheck={false} onChange={(event) => setCreateWorkDir(event.currentTarget.value)} />
        </label>
        <label className="dwc-debug-field">
          <span>模型</span>
          <select value={selectedModelId} disabled={busy || !modelSnapshot?.modelInfo?.models.length} onChange={(event) => {
            setSelectedModelId(event.currentTarget.value);
            setSelectedReasoningLevel("");
          }}>
            <option value="">创建时使用 Agent 默认模型；设置时请选择模型</option>
            {modelSnapshot?.modelInfo?.models.map((model) => <option key={model.id} value={model.id}>{model.name}（{model.id}）</option>)}
          </select>
        </label>
        <label className="dwc-debug-field">
          <span>思考等级</span>
          <select value={selectedReasoningLevel} disabled={busy || !selectedModel?.reasoning_levels.length} onChange={(event) => setSelectedReasoningLevel(event.currentTarget.value)}>
            <option value="">使用默认等级{selectedModel?.default_reasoning_level ? `（${selectedModel.default_reasoning_level}）` : ""}</option>
            {selectedModel?.reasoning_levels.map((level) => <option key={level} value={level}>{level}</option>)}
          </select>
        </label>
      </div>
      <div className="dwc-debug-intro"><p>{modelSnapshot === undefined ? "尚未读取模型目录。" : modelSnapshot.modelInfo === null ? "插件未提供模型目录，可继续使用默认创建或编辑原始命令。" : `已读取 ${modelSnapshot.sessions.length} 个会话、${modelSnapshot.modelInfo.models.length} 个模型。`}
        {selectedSession && ` 当前会话：${selectedSession.model ?? "模型未获取"}；思考等级：${selectedSession.reasoning_level ?? "未明确"}。`}</p></div>
    </section>
    <label className="dwc-debug-field">
      <span>命令内容</span>
      <textarea value={command} rows={9} spellCheck={false} onChange={(event) => setCommand(event.currentTarget.value)} />
    </label>
    <button type="button" className="dwc-primary dwc-debug-send" disabled={busy} onClick={() => void send()}>{busy ? (/"sync_msgs"/u.test(command) ? "等待上传完成…" : "处理中…") : "注入 cmd_session 命令"}</button>
    {error && <div className="dwc-debug-result dwc-error" role="alert">{error}</div>}
    {result && <pre className="dwc-debug-result" role="status">{result}</pre>}
    <section className="dwc-debug-message-section">
      <div className="dwc-debug-intro">
        <h3>Agent 消息 Debug</h3>
        <p>模拟一条普通入站消息，使用协议 <code>session_id</code> 路由到对应 DSH Agent，并实时拦截 Agent 的出站消息。</p>
      </div>
      <label className="dwc-debug-field">
        <span>自定义协议 session_id</span>
        <input value={messageSessionId} placeholder="填写已启用会话对应的协议 session_id" spellCheck={false} onChange={(event) => setMessageSessionId(event.currentTarget.value)} />
      </label>
      <label className="dwc-debug-field">
        <span>发送给 Agent 的消息</span>
        <textarea value={messageText} rows={5} onChange={(event) => setMessageText(event.currentTarget.value)} />
      </label>
      <button type="button" className="dwc-primary dwc-debug-send" disabled={messageBusy} onClick={() => void sendAgentMessage()}>{messageBusy ? "实时接收中…" : "注入消息并发送给 Agent"}</button>
      {messageError && <div className="dwc-debug-result dwc-error" role="alert">{messageError}</div>}
      {messageResult && <pre className="dwc-debug-result" role="status">{messageResult}</pre>}
    </section>
    <section className="dwc-debug-message-section">
      <div className="dwc-debug-intro">
        <h3>历史同步 Debug</h3>
        <p>导出协议 <code>session_id</code> 对应 DSH 会话的聊天记录，直接调用 <code>importHistoryMsgs</code> 分批上传，遇到失败批次即停止。</p>
      </div>
      <div className="dwc-debug-sync-row">
        <label className="dwc-debug-field">
          <span>协议 session_id</span>
          <input
            value={syncSessionId}
            placeholder="填写已启用会话对应的协议 session_id"
            spellCheck={false}
            onChange={(event) => setSyncSessionId(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === "Enter" && !syncBusy) void syncHistory(); }}
          />
        </label>
        <button type="button" className="dwc-primary dwc-debug-send" disabled={syncBusy} onClick={() => void syncHistory()}>{syncBusy ? "处理中…" : syncDryRun ? "生成 curl 模板" : "上传聊天记录"}</button>
      </div>
      <label className="dwc-debug-check">
        <input type="checkbox" checked={syncDryRun} disabled={syncBusy} onChange={(event) => setSyncDryRun(event.currentTarget.checked)} />
        <span>只生成 curl，不发送请求</span>
      </label>
      {syncError && <div className="dwc-debug-result dwc-error" role="alert">{syncError}</div>}
      {syncResult && syncResult.batches.some((batch) => batch.curl) && <div className="dwc-debug-presets">
        <button type="button" className="dwc-secondary" onClick={() => void copyCurl()}>{curlCopied ? "已复制" : "复制 curl 模板"}</button>
      </div>}
      {syncResult && <pre className={`dwc-debug-result${syncResult.success ? "" : " dwc-error"}`} role="status">{formatHistorySyncResult(syncResult)}</pre>}
    </section>
  </div>;
}

function createRemote(ctx: ClientContext): HermitKitRemote {
  const connection = ctx.get("connection");
  const call = async <T,>(endpoint: string, payload: unknown, parse: (value: unknown) => T): Promise<RpcResult<T>> => {
    const response = await connection.rpc.call(RPC_CHANNEL, "hermitkit", { endpoint, payload });
    if (!response.ok) return response;
    try {
      return { ok: true, value: parse(response.value) };
    } catch {
      return { ok: false, error: { code: "internal", message: "插件服务返回了无效数据。", details: {} } };
    }
  };
  return {
    sessions: () => call("sessions", {}, parseSnapshot),
    createSession: () => call("create_session", {}, parseCreatedSessionId),
    status: () => call("status", {}, parseAccountStatus),
    begin: () => call("begin", {}, parseAccountStatus),
    verify: (code) => call("verify", { code }, parseAccountStatus),
    unbind: () => call("unbind", {}, parseAccountStatus),
    forceUnbind: () => call("force_unbind", {}, parseAccountStatus),
    enable: (sessionId) => call("enable", { sessionId }, parseStatus),
    disable: (sessionId) => call("disable", { sessionId }, parseStatus),
    debugControl: (from, text, contextToken) => call(
      "debug_control",
      { from, text, ...(contextToken ? { contextToken } : {}) },
      parseDebugControlResult,
    ),
    debugMessage: (from, sessionId, text, contextToken) => call(
      "debug_message",
      { from, sessionId, text, ...(contextToken ? { contextToken } : {}) },
      parseMessageDebugResult,
    ),
    debugMessageStart: (from, sessionId, text, contextToken) => call(
      "debug_message_start",
      { from, sessionId, text, ...(contextToken ? { contextToken } : {}) },
      parseMessageDebugStart,
    ),
    debugMessagePoll: (debugId, cursor) => call(
      "debug_message_poll",
      { debugId, cursor },
      parseMessageDebugPoll,
    ),
    debugSyncHistory: (sessionId, dryRun) => call("debug_sync_history", { sessionId, dryRun }, parseHistorySyncResult),
  };
}

function parseSnapshot(value: unknown): ConnectorSnapshot {
  if (!isRecord(value) || !Array.isArray(value.sessions)) throw new Error("invalid snapshot");
  return {
    account: parseAccountStatus(value.account),
    sessions: value.sessions.map(parseSession),
  };
}

function parseCreatedSessionId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error("invalid created session id");
  return value;
}

function parseSession(value: unknown): SessionView {
  if (!isRecord(value)) throw new Error("invalid session");
  if (typeof value.id !== "string" || typeof value.title !== "string" || typeof value.workspace !== "string") throw new Error("invalid session");
  if (typeof value.createdAt !== "number" || !Number.isSafeInteger(value.createdAt)) throw new Error("invalid session");
  if (typeof value.live !== "boolean" || typeof value.persisted !== "boolean") throw new Error("invalid session");
  return { id: value.id, title: value.title, workspace: value.workspace, createdAt: value.createdAt, live: value.live, persisted: value.persisted, status: parseStatus(value.status) };
}

function parseAccountStatus(value: unknown): AccountStatus {
  if (!isRecord(value) || !isPhase(value.phase)) throw new Error("invalid account status");
  const result: MutableAccountStatus = { phase: value.phase as Phase };
  copyStatusFields(value, result);
  return result;
}

function parseStatus(value: unknown): SessionStatus {
  if (!isRecord(value) || typeof value.sessionId !== "string" || typeof value.enabled !== "boolean" || !isPhase(value.phase)) throw new Error("invalid status");
  const result: MutableSessionStatus = { sessionId: value.sessionId, enabled: value.enabled, phase: value.phase as Phase };
  copyStatusFields(value, result);
  return result;
}

function parseDebugControlResult(value: unknown): DebugControlResult {
  if (!isRecord(value) || typeof value.handled !== "boolean" || !Array.isArray(value.outbound)) {
    throw new Error("invalid debug control result");
  }
  return {
    handled: value.handled,
    outbound: value.outbound.map(parseDebugOutboundMessage),
  };
}

function formatDebugResult(value: DebugControlResult): string {
  const lines = [`handled: ${value.handled}`, `outbound: ${value.outbound.length}`];
  value.outbound.forEach((message, index) => {
    lines.push(
      "",
      `outbound[${index}]`,
      `to: ${message.to}`,
      `session_id: ${message.sessionId}`,
      ...(message.contextToken ? [`context_token: ${message.contextToken}`] : []),
      "text:",
      formatDebugMessageText(message.text),
    );
  });
  return lines.join("\n");
}

function formatDebugMessageText(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function parseDebugOutboundMessage(value: unknown): DebugOutboundMessage {
  if (!isRecord(value) || typeof value.to !== "string" || typeof value.text !== "string" || typeof value.sessionId !== "string") {
    throw new Error("invalid debug outbound message");
  }
  if (value.contextToken !== undefined && typeof value.contextToken !== "string") {
    throw new Error("invalid debug outbound context token");
  }
  return {
    to: value.to,
    text: value.text,
    sessionId: value.sessionId,
    ...(typeof value.contextToken === "string" ? { contextToken: value.contextToken } : {}),
  };
}

function parseMessageDebugResult(value: unknown): MessageDebugResult {
  if (!isRecord(value) || typeof value.localSessionId !== "string" || !Array.isArray(value.outbound)) {
    throw new Error("invalid message debug result");
  }
  return {
    localSessionId: value.localSessionId,
    outbound: value.outbound.map(parseMessageDebugOutbound),
  };
}

function parseMessageDebugStart(value: unknown): MessageDebugStart {
  if (!isRecord(value)
    || typeof value.debugId !== "string"
    || typeof value.localSessionId !== "string"
    || typeof value.cursor !== "number"
    || !Number.isSafeInteger(value.cursor)
    || value.cursor < 0) {
    throw new Error("invalid message debug start result");
  }
  return {
    debugId: value.debugId,
    localSessionId: value.localSessionId,
    cursor: value.cursor,
  };
}

function parseMessageDebugPoll(value: unknown): MessageDebugPoll {
  if (!isRecord(value)
    || typeof value.debugId !== "string"
    || typeof value.localSessionId !== "string"
    || typeof value.cursor !== "number"
    || !Number.isSafeInteger(value.cursor)
    || value.cursor < 0
    || typeof value.done !== "boolean"
    || !Array.isArray(value.outbound)) {
    throw new Error("invalid message debug poll result");
  }
  if (value.error !== undefined && typeof value.error !== "string") {
    throw new Error("invalid message debug poll error");
  }
  return {
    debugId: value.debugId,
    localSessionId: value.localSessionId,
    cursor: value.cursor,
    done: value.done,
    outbound: value.outbound.map(parseMessageDebugOutbound),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

function parseMessageDebugOutbound(value: unknown): MessageDebugOutbound {
  if (!isRecord(value) || (value.kind !== "text" && value.kind !== "stream") || typeof value.action !== "string" || typeof value.to !== "string" || typeof value.sessionId !== "string") {
    throw new Error("invalid message debug outbound");
  }
  if (value.contextToken !== undefined && typeof value.contextToken !== "string") {
    throw new Error("invalid message debug context token");
  }
  if (value.text !== undefined && typeof value.text !== "string") {
    throw new Error("invalid message debug text");
  }
  if (value.end !== undefined && typeof value.end !== "boolean") {
    throw new Error("invalid message debug end flag");
  }
  if (value.clientId !== undefined && typeof value.clientId !== "string") {
    throw new Error("invalid message debug client id");
  }
  return {
    kind: value.kind,
    action: value.action,
    to: value.to,
    sessionId: value.sessionId,
    ...(typeof value.contextToken === "string" ? { contextToken: value.contextToken } : {}),
    ...(typeof value.text === "string" ? { text: value.text } : {}),
    ...(typeof value.end === "boolean" ? { end: value.end } : {}),
    ...(typeof value.clientId === "string" ? { clientId: value.clientId } : {}),
  };
}

function formatMessageDebugResult(value: MessageDebugResult): string {
  const lines = [`local_sessionid: ${value.localSessionId}`, `outbound: ${value.outbound.length}`];
  value.outbound.forEach((message, index) => {
    lines.push(
      "",
      `outbound[${index}]`,
      `kind: ${message.kind}`,
      `action: ${message.action}`,
      `to: ${message.to}`,
      `session_id: ${message.sessionId}`,
      ...(message.contextToken ? [`context_token: ${message.contextToken}`] : []),
      ...(message.clientId ? [`client_id: ${message.clientId}`] : []),
      ...(message.end === undefined ? [] : [`end: ${String(message.end)}`]),
      ...(message.text === undefined ? [] : ["text:", formatDebugMessageText(message.text)]),
    );
  });
  return lines.join("\n");
}

function parseHistorySyncResult(value: unknown): HistorySyncResult {
  if (
    !isRecord(value)
    || typeof value.sessionId !== "string"
    || typeof value.localSessionId !== "string"
    || typeof value.success !== "boolean"
    || typeof value.dryRun !== "boolean"
    || !Array.isArray(value.batches)
    || !Array.isArray(value.preview)
    || !["exported", "userMessages", "botMessages", "totalBytes", "exportDurationMs"].every((key) => typeof value[key] === "number")
  ) {
    throw new Error("invalid history sync result");
  }
  return {
    sessionId: value.sessionId,
    localSessionId: value.localSessionId,
    exported: value.exported as number,
    userMessages: value.userMessages as number,
    botMessages: value.botMessages as number,
    totalBytes: value.totalBytes as number,
    exportDurationMs: value.exportDurationMs as number,
    success: value.success,
    dryRun: value.dryRun,
    batches: value.batches.map(parseHistorySyncBatch),
    preview: value.preview.map(parseHistorySyncPreview),
  };
}

function parseHistorySyncBatch(value: unknown): HistorySyncBatch {
  if (
    !isRecord(value)
    || !["index", "count", "bytes", "durationMs"].every((key) => typeof value[key] === "number")
    || typeof value.firstClientId !== "string"
    || typeof value.lastClientId !== "string"
    || (value.errcode !== undefined && typeof value.errcode !== "number")
    || (value.error !== undefined && typeof value.error !== "string")
    || (value.curl !== undefined && typeof value.curl !== "string")
  ) {
    throw new Error("invalid history sync batch");
  }
  return {
    index: value.index as number,
    count: value.count as number,
    bytes: value.bytes as number,
    durationMs: value.durationMs as number,
    firstClientId: value.firstClientId,
    lastClientId: value.lastClientId,
    ...(typeof value.errcode === "number" ? { errcode: value.errcode } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
    ...(value.http === undefined ? {} : { http: parseHistorySyncHttp(value.http) }),
    ...(typeof value.curl === "string" ? { curl: value.curl } : {}),
  };
}

function parseStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value) || !Object.values(value).every((entry) => typeof entry === "string")) {
    throw new Error("invalid history sync headers");
  }
  return value as Record<string, string>;
}

function parseHistorySyncHttp(value: unknown): HistorySyncHttp {
  if (
    !isRecord(value)
    || typeof value.method !== "string"
    || typeof value.url !== "string"
    || typeof value.requestBodyPreview !== "string"
    || !["requestBytes", "startedAt", "durationMs"].every((key) => typeof value[key] === "number")
    || (value.status !== undefined && typeof value.status !== "number")
    || (value.responseBody !== undefined && typeof value.responseBody !== "string")
    || (value.error !== undefined && typeof value.error !== "string")
  ) {
    throw new Error("invalid history sync http");
  }
  return {
    method: value.method,
    url: value.url,
    requestHeaders: parseStringRecord(value.requestHeaders),
    requestBytes: value.requestBytes as number,
    requestBodyPreview: value.requestBodyPreview,
    startedAt: value.startedAt as number,
    durationMs: value.durationMs as number,
    ...(typeof value.status === "number" ? { status: value.status } : {}),
    ...(value.responseHeaders === undefined ? {} : { responseHeaders: parseStringRecord(value.responseHeaders) }),
    ...(typeof value.responseBody === "string" ? { responseBody: value.responseBody } : {}),
    ...(typeof value.error === "string" ? { error: value.error } : {}),
  };
}

function parseHistorySyncPreview(value: unknown): HistorySyncPreview {
  if (
    !isRecord(value)
    || typeof value.clientId !== "string"
    || typeof value.messageType !== "number"
    || typeof value.createTimeMs !== "number"
    || typeof value.text !== "string"
    || !Array.isArray(value.itemTypes)
    || !value.itemTypes.every((type) => typeof type === "number")
  ) {
    throw new Error("invalid history sync preview");
  }
  return {
    clientId: value.clientId,
    messageType: value.messageType,
    createTimeMs: value.createTimeMs,
    itemTypes: value.itemTypes as number[],
    text: value.text,
  };
}

const IMPORT_HISTORY_ERRCODES: Readonly<Record<number, string>> = {
  0: "OK",
  1001: "AUTH_FAILED",
  1002: "INVALID_ARGUMENT",
  1005: "STORAGE_FAILED",
};

function formatHistorySyncResult(value: HistorySyncResult): string {
  const uploaded = value.batches.filter((batch) => batch.errcode === 0).reduce((sum, batch) => sum + batch.count, 0);
  const uploadMs = value.batches.reduce((sum, batch) => sum + batch.durationMs, 0);
  const lines = [
    `result: ${value.dryRun ? "dry-run (not sent)" : value.success ? "success" : "fail"}`,
    `session_id: ${value.sessionId}`,
    `local_sessionid: ${value.localSessionId}`,
    `exported: ${String(value.exported)} (user ${String(value.userMessages)}, bot ${String(value.botMessages)}), ${formatBytes(value.totalBytes)}, export ${String(value.exportDurationMs)} ms`,
    value.dryRun
      ? `batches: ${String(value.batches.length)}`
      : `uploaded: ${String(uploaded)}/${String(value.exported)} in ${String(value.batches.length)} batch(es), upload ${String(uploadMs)} ms`,
  ];
  value.batches.forEach((batch) => {
    const status = value.dryRun
      ? "not sent"
      : batch.error !== undefined
      ? `error: ${batch.error}`
      : `errcode: ${String(batch.errcode)} ${IMPORT_HISTORY_ERRCODES[batch.errcode ?? -1] ?? ""}`.trimEnd();
    lines.push(
      "",
      `batch[${String(batch.index)}] ${String(batch.count)} msgs, ${formatBytes(batch.bytes)}, ${String(batch.durationMs)} ms`,
      `  ${status}`,
      `  client_id: ${batch.firstClientId} .. ${batch.lastClientId}`,
      ...(batch.http ? formatHistorySyncHttp(batch.http) : []),
      ...(batch.curl ? ["  curl:", ...batch.curl.split("\n").map((line) => `    ${line}`)] : []),
    );
  });
  if (value.preview.length > 0) {
    lines.push("", "messages:");
    value.preview.forEach((message, index) => {
      const role = message.messageType === 1 ? "user" : message.messageType === 2 ? "bot " : `t${String(message.messageType)}  `;
      lines.push(
        `  [${String(index)}] ${role} ${formatFullTime(message.createTimeMs)} ${message.clientId} items=[${message.itemTypes.join(",")}]`,
        ...(message.text ? [`      ${message.text}`] : []),
      );
    });
  }
  return lines.join("\n");
}

function formatHistorySyncHttp(http: HistorySyncHttp): string[] {
  const headers = (record: Readonly<Record<string, string>>): string[] =>
    Object.entries(record).map(([key, value]) => `      ${key}: ${value}`);
  return [
    `  http: ${http.method} ${http.url}`,
    `    started: ${formatFullTime(http.startedAt)}, ${String(http.durationMs)} ms`,
    "    request headers:",
    ...headers(http.requestHeaders),
    `    request summary (${formatBytes(http.requestBytes)}):`,
    `      ${http.requestBodyPreview}`,
    ...(http.error !== undefined ? [`    error: ${http.error}`] : []),
    ...(http.status !== undefined ? [`    response status: ${String(http.status)}`] : []),
    ...(http.responseHeaders ? ["    response headers:", ...headers(http.responseHeaders)] : []),
    ...(http.responseBody !== undefined ? ["    response body:", `      ${http.responseBody || "(empty)"}`] : []),
  ];
}

function formatBytes(bytes: number): string {
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${String(bytes)} B`;
}

function formatFullTime(value: number): string {
  const date = new Date(value);
  const pad = (part: number, size = 2): string => String(part).padStart(size, "0");
  return `${String(date.getFullYear())}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function copyStatusFields(value: Record<string, unknown>, result: MutableAccountStatus | MutableSessionStatus): void {
  for (const key of ["qrImage", "qrUrl", "accountId", "userId", "error"] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "string") throw new Error("invalid status");
      result[key] = value[key];
    }
  }
  if (value.verifyRetry !== undefined) {
    if (typeof value.verifyRetry !== "boolean") throw new Error("invalid status");
    result.verifyRetry = value.verifyRetry;
  }
  for (const key of ["boundAt", "lastInboundAt"] as const) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== "number" || !Number.isSafeInteger(value[key])) throw new Error("invalid status");
      result[key] = value[key];
    }
  }
  if (value.historySync !== undefined) {
    const sync = value.historySync;
    if (!isRecord(sync)
      || !["initial", "incremental", "idle", "error"].includes(String(sync.phase))
      || !Number.isSafeInteger(sync.completed) || Number(sync.completed) < 0
      || !Number.isSafeInteger(sync.total) || Number(sync.total) < Number(sync.completed)
      || (sync.lastSyncTime !== undefined && (!Number.isSafeInteger(sync.lastSyncTime) || Number(sync.lastSyncTime) < 0))
      || (sync.error !== undefined && typeof sync.error !== "string")) throw new Error("invalid history sync status");
    result.historySync = {
      phase: sync.phase as HermitKitHistorySyncStatus["phase"],
      completed: sync.completed as number,
      total: sync.total as number,
      ...(sync.lastSyncTime === undefined ? {} : { lastSyncTime: sync.lastSyncTime as number }),
      ...(typeof sync.error === "string" ? { error: sync.error } : {}),
    };
  }
}

type MutableAccountStatus = { -readonly [K in keyof AccountStatus]: AccountStatus[K] };
type MutableSessionStatus = { -readonly [K in keyof SessionStatus]: SessionStatus[K] };
const PHASES = new Set<Phase>(["idle", "starting", "qr", "scanned", "verify-code", "online", "offline", "expired", "error"]);

function isPhase(value: unknown): value is Phase {
  return typeof value === "string" && PHASES.has(value as Phase);
}

function isBindingPhase(phase: Phase): boolean {
  return phase === "starting" || phase === "qr" || phase === "scanned" || phase === "verify-code";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function phaseLabel(phase: Phase): string {
  switch (phase) {
    case "idle": return "未绑定";
    case "starting": return "正在启动";
    case "qr": return "等待扫码";
    case "scanned": return "等待确认";
    case "verify-code": return "需要验证码";
    case "online": return "在线";
    case "offline": return "离线";
    case "expired": return "二维码已过期";
    case "error": return "异常";
  }
}

function accountStatusClass(status: AccountStatus): string {
  return status.accountId === undefined ? `dwc-${status.phase}` : "dwc-bound";
}

function formatTime(value: number): string {
  return new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(value));
}

const CSS = `
.dwc-card {
  list-style: none;
  box-sizing: border-box;
  border: 1px solid var(--dsw-alias-border-l2, #e5e7eb);
  border-radius: 12px;
  background: var(--dsw-alias-bg-layer-3, #fff);
  overflow: hidden;
}
.dwc-account { display: flex; flex-direction: column; gap: 12px; padding: 16px; }
.dwc-account-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
.dwc-account-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; }
.dwc-detail-title { display: flex; align-items: flex-start; gap: 10px; min-width: 0; }
.dwc-detail-title > div { display: flex; min-width: 0; flex-direction: column; gap: 4px; }
.dwc-detail-title strong { color: var(--dsw-alias-label-primary, #0f1115); font-size: 15px; }
.dwc-detail-title small { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 13px; }
.dwc-badge { flex: none; border-radius: 999px; padding: 2px 8px; background: var(--dsw-alias-bg-module-platform, #f3f4f6); color: var(--dsw-alias-label-secondary, #4b5563); font-size: 11px; white-space: nowrap; }
.dwc-bound, .dwc-enabled { color: var(--dsw-alias-brand-primary, #2563eb); }
.dwc-error, .dwc-expired { color: var(--dsw-alias-label-error, #dc2626); }
.dwc-bind-panel { display: flex; flex-direction: column; gap: 12px; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l2, #e5e7eb); }
.dwc-qr { display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 10px; border-radius: 9px; background: var(--dsw-alias-bg-layer-2, #f9fafb); color: var(--dsw-alias-label-secondary, #4b5563); font-size: 12px; text-align: center; }
.dwc-qr img { box-sizing: border-box; width: 220px; max-width: 100%; aspect-ratio: 1; background: #fff; padding: 8px; border-radius: 8px; }
.dwc-qr p { margin: 0; }
.dwc-qr a { color: var(--dsw-alias-brand-primary, #2563eb); }
.dwc-notice, .dwc-meta { display: flex; flex-direction: column; gap: 4px; overflow-wrap: anywhere; border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f9fafb); padding: 10px; color: var(--dsw-alias-label-secondary, #4b5563); font-size: 12px; }
.dwc-field { display: flex; flex-direction: column; gap: 7px; color: var(--dsw-alias-label-primary, #0f1115); font-size: 13px; }
.dwc-field input, .dwc-search input { box-sizing: border-box; width: 100%; height: 36px; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f9fafb); color: var(--dsw-alias-label-primary, #0f1115); padding: 7px 10px; font: inherit; }
.dwc-field input:focus-visible, .dwc-search input:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary, #2563eb); }
.dwc-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; padding-top: 12px; border-top: 1px solid var(--dsw-alias-border-l2, #e5e7eb); }
.dwc-message { min-width: 0; margin-right: auto; color: var(--dsw-alias-label-secondary, #4b5563); font-size: 12px; }
.dwc-primary, .dwc-secondary, .dwc-create { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; min-height: 36px; appearance: none; border-radius: 8px; padding: 7px 13px; font: inherit; font-size: 13px; line-height: 1.4; cursor: pointer; white-space: nowrap; }
.dwc-primary, .dwc-create { border: 1px solid var(--dsw-alias-label-primary, #0f1115); background: var(--dsw-alias-label-primary, #0f1115); color: var(--dsw-alias-bg-layer-3, #fff); }
.dwc-primary:hover:not(:disabled), .dwc-create:hover:not(:disabled) { filter: brightness(.92); }
.dwc-secondary { border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); background: transparent; color: var(--dsw-alias-label-secondary, #4b5563); }
.dwc-primary:disabled, .dwc-secondary:disabled, .dwc-create:disabled { opacity: .45; cursor: default; }
.dwc-unbind-dialog { box-sizing: border-box; width: min(460px, calc(100vw - 32px)); max-height: calc(100dvh - 32px); overflow: auto; margin: auto; padding: 24px; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 12px; background: var(--dsw-alias-bg-layer-3, #fff); color: var(--dsw-alias-label-primary, #0f1115); box-shadow: 0 20px 60px #0003; font: inherit; }
.dwc-unbind-dialog::backdrop { background: #0006; }
.dwc-unbind-dialog h2 { margin: 0 0 12px; font-size: 17px; }
.dwc-unbind-dialog p { margin: 0 0 12px; font-size: 13px; line-height: 1.7; }
.dwc-unbind-detail { color: var(--dsw-alias-label-tertiary, #6b7280); overflow-wrap: anywhere; }
.dwc-unbind-actions { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 20px; }
.dwc-force-unbind { color: var(--dsw-alias-label-error, #dc2626); }
.dwc-sessions-panel { border-top: 1px solid var(--dsw-alias-border-l2, #e5e7eb); }
.dwc-sessions-summary { display: flex; align-items: center; gap: 12px; box-sizing: border-box; padding: 13px 16px; cursor: pointer; list-style: none; }
.dwc-sessions-summary::-webkit-details-marker { display: none; }
.dwc-sessions-summary-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 3px; }
.dwc-sessions-summary-copy strong { color: var(--dsw-alias-label-primary, #0f1115); font-size: 14px; }
.dwc-sessions-summary-copy small { color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 12px; }
.dwc-chevron { width: 7px; height: 7px; flex: none; border-right: 2px solid var(--dsw-alias-label-tertiary, #6b7280); border-bottom: 2px solid var(--dsw-alias-label-tertiary, #6b7280); transform: rotate(45deg); transition: transform .15s; }
.dwc-sessions-panel[open] .dwc-chevron { transform: rotate(225deg); }
.dwc-sessions-body { padding: 0 16px 16px; }
.dwc-session-tools { display: flex; align-items: flex-end; gap: 10px; padding: 0 0 12px; }
.dwc-search { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 7px; color: var(--dsw-alias-label-primary, #0f1115); font-size: 13px; font-weight: 600; }
.dwc-create { flex: none; min-width: 128px; }
.dwc-session-list { max-height: 360px; overflow: auto; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 8px; }
.dwc-session { display: flex; align-items: center; min-width: 0; gap: 8px; padding: 10px; border-bottom: 1px solid var(--dsw-alias-border-l2, #e5e7eb); }
.dwc-session:last-child { border-bottom: 0; }
.dwc-session:hover { background: var(--dsw-alias-bg-module-platform, #f3f4f6); }
.dwc-session-copy { display: flex; min-width: 0; flex: 1; flex-direction: column; gap: 3px; }
.dwc-session-copy strong { overflow: hidden; color: var(--dsw-alias-label-primary, #0f1115); font-size: 13px; text-overflow: ellipsis; white-space: nowrap; }
.dwc-session-copy small { overflow: hidden; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 11px; text-overflow: ellipsis; white-space: nowrap; }
.dwc-toggle { position: relative; display: block; width: 30px; height: 18px; flex: 0 0 30px; cursor: pointer; }
.dwc-toggle input { position: absolute; inset: 0; z-index: 1; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: pointer; }
.dwc-toggle span { position: absolute; inset: 0; display: block; border-radius: 999px; background: var(--dsw-alias-border-l2, #d1d5db); pointer-events: none; transition: background .15s; }
.dwc-toggle span::after { position: absolute; top: 3px; left: 3px; width: 12px; height: 12px; border-radius: 50%; background: var(--dsw-alias-bg-layer-3, #fff); content: ''; transition: transform .15s; }
.dwc-toggle input:checked + span { background: var(--dsw-alias-brand-primary, #2563eb); }
.dwc-toggle input:checked + span::after { transform: translateX(12px); }
.dwc-toggle input:focus-visible + span { outline: 2px solid var(--dsw-alias-brand-primary, #2563eb); outline-offset: 2px; }
.dwc-toggle input:disabled { cursor: default; }
.dwc-toggle input:disabled + span { opacity: .45; }
.dwc-empty { padding: 20px; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 13px; text-align: center; }
.dwc-debug-page { display: flex; flex-direction: column; gap: 14px; padding: 16px; color: var(--dsw-alias-label-primary, #0f1115); }
.dwc-debug-intro { display: flex; flex-direction: column; gap: 5px; }
.dwc-debug-intro h3 { margin: 0; font-size: 16px; }
.dwc-debug-intro p { margin: 0; color: var(--dsw-alias-label-tertiary, #6b7280); font-size: 13px; line-height: 1.5; }
.dwc-debug-intro code { border-radius: 4px; background: var(--dsw-alias-bg-module-platform, #f3f4f6); padding: 1px 4px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
.dwc-debug-presets { display: flex; gap: 8px; flex-wrap: wrap; }
.dwc-debug-inputs { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.dwc-debug-model-settings { display: flex; flex-direction: column; gap: 12px; padding: 14px; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 10px; }
.dwc-debug-model-settings > button { align-self: flex-start; }
.dwc-debug-message-section { display: flex; flex-direction: column; gap: 14px; padding-top: 16px; border-top: 1px solid var(--dsw-alias-border-l2, #e5e7eb); }
.dwc-debug-field { display: flex; flex-direction: column; gap: 7px; color: var(--dsw-alias-label-primary, #0f1115); font-size: 13px; font-weight: 600; }
.dwc-debug-field input, .dwc-debug-field select { box-sizing: border-box; width: 100%; height: 36px; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f9fafb); color: var(--dsw-alias-label-primary, #0f1115); padding: 7px 10px; font: inherit; }
.dwc-debug-field input:focus-visible, .dwc-debug-field select:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary, #2563eb); }
.dwc-debug-field textarea { box-sizing: border-box; width: 100%; min-height: 180px; resize: vertical; border: 1px solid var(--dsw-alias-border-l2, #e5e7eb); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f9fafb); color: var(--dsw-alias-label-primary, #0f1115); padding: 10px; font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; }
.dwc-debug-field textarea:focus-visible { outline: none; border-color: var(--dsw-alias-brand-primary, #2563eb); }
.dwc-debug-send { align-self: flex-start; }
.dwc-debug-sync-row { display: flex; align-items: flex-end; gap: 10px; }
.dwc-debug-sync-row .dwc-debug-field { min-width: 0; flex: 1; }
.dwc-debug-sync-row .dwc-debug-send { align-self: flex-end; flex: none; }
.dwc-debug-check { display: inline-flex; align-items: center; gap: 7px; align-self: flex-start; color: var(--dsw-alias-label-secondary, #4b5563); font-size: 13px; cursor: pointer; }
.dwc-debug-check input { width: 14px; height: 14px; margin: 0; }
.dwc-debug-result { box-sizing: border-box; width: 100%; margin: 0; border-radius: 8px; background: var(--dsw-alias-bg-layer-2, #f9fafb); padding: 10px; color: var(--dsw-alias-label-secondary, #4b5563); font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
.dwc-debug-result.dwc-error { color: var(--dsw-alias-label-error, #dc2626); }
@media (max-width: 760px) {
  .dwc-account-head { align-items: flex-start; flex-direction: column; }
  .dwc-account-actions { justify-content: flex-start; }
  .dwc-session-tools { align-items: stretch; flex-direction: column; }
  .dwc-create { width: 100%; }
  .dwc-sessions-body { padding-right: 12px; padding-left: 12px; }
  .dwc-debug-inputs { grid-template-columns: minmax(0, 1fr); }
  .dwc-debug-page { padding: 12px; }
  .dwc-debug-send { width: 100%; }
  .dwc-debug-sync-row { align-items: stretch; flex-direction: column; }
}
`;

export const inject = ["slots", "connection"];

function isDebugEnabled(): boolean {
  return (globalThis as { __DSH_HERMITKIT_DEBUG__?: unknown }).__DSH_HERMITKIT_DEBUG__ === true;
}

export function apply(ctx: ClientContext): void {
  const remote = createRemote(ctx);
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = PACKAGE_NAME;
    style.textContent = CSS;
    document.head.appendChild(style);
    return () => style.remove();
  }, "hermitkit settings styles");
  ctx.slots.inject("plugins.bundle.config", () => ctx.slots.register({
    name: "plugins.bundle.config",
    key: PACKAGE_NAME,
    inject: () => ({ remote }),
  }, HermitKitSettingsCard));
  if (!isDebugEnabled()) return;
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: "hermitkit-debug",
    order: 20,
    label: () => "HermitKit Debug",
    inject: () => ({
      remote: {
        debugControl: remote.debugControl,
        debugMessageStart: remote.debugMessageStart,
        debugMessagePoll: remote.debugMessagePoll,
        debugSyncHistory: remote.debugSyncHistory,
      },
    }),
  }, HermitKitDebugPage));
}
