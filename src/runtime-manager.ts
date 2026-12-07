import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { installModelSelection, type AgentHandle } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-permission-presets";
import { SessionId } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-workspace";
import type { CreateSessionOptions, InboundMessage, SessionProvider, HermitKitClient } from "@hermitkit/hermitkit-channel-sdk";
import { creationModelSelection, getModelInfo, installSessionModelSelection, modelId, sessionModelSelection } from "./model-selection.js";
import { CONTROL_SESSION_ID, createHermitKitClient, loadHermitKitAccount, sendMessageHermitKit, SessionAccess, SessionControlAction } from "@hermitkit/hermitkit-channel-sdk";
import type { OutboundClient } from "./outbound-stream.js";
import { AgentBridge } from "./agent-bridge.js";
import type { BindingStore } from "./binding-store.js";
import { DebugOutboundClient } from "./debug-outbound.js";
import { HistoryExporter } from "./history-exporter.js";
import { HistorySynchronizer } from "./history-sync.js";
import { runHistorySyncDebug } from "./history-sync-debug.js";
import { InboundClientIdStore } from "./inbound-client-id-store.js";
import { messageClientIdScope } from "./message-client-id.js";
import type { SessionCatalog } from "./session-catalog.js";
import { installToolCompatibilityAliases } from "./tool-compat.js";
import type {
  HermitKitAccountStatus,
  HermitKitBinding,
  HermitKitDebugResult,
  HermitKitHistorySyncDebugResult,
  HermitKitMessageDebugPoll,
  HermitKitMessageDebugResult,
  HermitKitMessageDebugStart,
  HermitKitSessionStatus,
} from "./types.js";

interface RuntimeEntry {
  readonly binding: HermitKitBinding;
  readonly client: HermitKitClient;
  readonly historyExporter: HistoryExporter;
  readonly clientIdScope: (protocolSessionId: string) => string;
  phase: "starting" | "online" | "offline" | "error";
  error?: string;
  lastInboundAt?: number;
  historySync?: HistorySynchronizer;
}

interface DebugMessageJob {
  readonly localSessionId: string;
  readonly outbound: DebugOutboundClient;
  done: boolean;
  error?: string;
}

function resolveWorkDir(workDir: string): string {
  if (workDir === "~") return homedir();
  if (workDir.startsWith("~/") || workDir.startsWith("~\\")) {
    return resolve(homedir(), workDir.slice(2));
  }
  return resolve(workDir);
}

export interface RuntimeManagerOptions {
  readonly baseUrl: string;
  /** AppSvr gateway for history imports and task notifications. */
  readonly appBaseUrl?: string;
  readonly stateDir?: string;
  readonly botAgent: string;
  readonly turnTimeoutMs: number;
}

/** Owns the one channel monitor and routes protocol sessions to DSH sessions. */
export class RuntimeManager {
  private runtime?: RuntimeEntry;
  private readonly tasks = new Set<Promise<void>>();
  private readonly createdAgentHandles = new Set<AgentHandle>();
  private readonly debugMessageJobs = new Map<string, DebugMessageJob>();
  private readonly bridge: AgentBridge;
  private readonly inboundClientIds: InboundClientIdStore;
  private queue = Promise.resolve();
  private active = true;
  private readonly protocolManagedSessions = new Set<string>();
  private readonly stopAgentCreated: () => void;
  private readonly stopSessionEvents: () => void;

  constructor(
    private readonly ctx: Context,
    private readonly bindings: BindingStore,
    private readonly catalog: SessionCatalog,
    private readonly options: RuntimeManagerOptions,
    private readonly onError: (error: unknown) => void,
  ) {
    this.inboundClientIds = InboundClientIdStore.forStateDir(options.stateDir);
    this.bridge = new AgentBridge(ctx, options.turnTimeoutMs, onError, this.inboundClientIds);
    this.stopSessionEvents = ctx.on("session/event", (session, event) => {
      this.catalog.recordActivity(String(session.id), event.time);
    }, { global: true });
    this.stopAgentCreated = ctx.on("agent/created", ({ agent, source }) => {
      // session/created also fires for restored sessions. Only fresh agents
      // should enable a channel binding; resume keeps the SDK's saved state.
      if (source === "resume" || agent.session.header.origin === "subagent") return undefined;
      const task = this.enableNewSession(String(agent.session.id));
      this.tasks.add(task);
      void task.catch(this.onError).finally(() => this.tasks.delete(task));
      return undefined;
    }, { global: true });
  }

  private createSessionProvider(historyExporter: HistoryExporter): SessionProvider {
    return {
      getModelInfo: () => getModelInfo(this.ctx),
      listSession: async () => {
        const sessions = await this.catalog.list();
        return Promise.all(sessions.map(async (session) => {
          const agent = this.ctx.agents.get(SessionId(session.id));
          const selection = agent ? sessionModelSelection(this.ctx, agent.session) : session.modelSelection;
          return {
            localSessionId: session.id,
            workDir: session.workDir,
            desc: session.title,
            updateTime: session.updateTime,
            blank: session.blank,
            access: await this.accessForSession(session.id),
            archived: session.archived,
            origin: session.origin,
            model: selection ? modelId(selection.provider, selection.model) : null,
            reasoningLevel: selection?.reasoningEffort ?? null,
          };
        }));
      },
      listWorkspaces: async () => this.catalog.listWorkspaces().map((workspace) => ({
        id: workspace.id,
        title: workspace.title,
        path: workspace.path,
        createdAt: workspace.createdAt,
        sessionIds: [...workspace.sessionIds],
      })),
      createSession: async (workDir, options) => {
        return this.createSession(workDir, true, options);
      },
      setAccess: async (localSessionId, access) => {
        await this.bridge.setAccess(localSessionId, presetForAccess(access));
      },
      setModel: async (localSessionId, options) => {
        await this.bridge.setModel(localSessionId, options);
      },
      listHistoryMessages: async (localSessionId) => historyExporter.export(localSessionId),
    };
  }

  /** Create a DSH session under a registered workspace and return its id. */
  async createSession(workDir = process.cwd(), protocolManaged = false, options?: CreateSessionOptions): Promise<string> {
    const requestedWorkDir = workDir.trim();
    if (!requestedWorkDir) throw new Error("会话工作目录不能为空。");
    const resolvedWorkDir = resolveWorkDir(requestedWorkDir);
    const selection = await creationModelSelection(this.ctx, options);

    // WorkspaceRegistry only accepts existing directories. Creating it here
    // also makes the session's sandbox root deterministic for a new project.
    await mkdir(resolvedWorkDir, { recursive: true });
    const workspace = await this.ctx.workspaceRegistry.create(resolvedWorkDir);
    const presetId = (await this.ctx.agentPresets.resolve()).id;
    const sessionId = SessionId(`hermitkit-${randomUUID()}`);
    this.protocolManagedSessions.add(String(sessionId));
    let handle: AgentHandle | undefined;
    try {
      handle = await this.ctx.agents.create({
        sessionId,
        meta: { cwd: workspace.path, agentPreset: presetId },
        agentOptions: { ...selection },
        setup: async (agentCtx, agent) => {
          if ("model" in agent) installModelSelection(agentCtx);
          agent.session.append("model/selection", selection);
          installSessionModelSelection(this.ctx, agent, selection);
          await this.ctx.agentPresets.mount(agentCtx, presetId);
          installToolCompatibilityAliases(agentCtx);
        },
      });
      await workspace.attachSession(sessionId);
      await this.ctx.sessions.flush(handle.agent.session);
    } catch (error) {
      this.protocolManagedSessions.delete(String(sessionId));
      await handle?.dispose().catch(() => undefined);
      throw error;
    }
    this.createdAgentHandles.add(handle);
    if (!protocolManaged) {
      this.protocolManagedSessions.delete(String(sessionId));
      await this.enableNewSession(String(sessionId));
    }
    return String(handle.agent.session.id);
  }

  /** Reconcile the one monitor with the latest durable account binding. */
  reconcile(): Promise<void> {
    this.queue = this.queue.then(() => this.reconcileNow(), () => this.reconcileNow());
    return this.queue;
  }

  /** Return account-level runtime state after login state has settled. */
  accountStatus(): HermitKitAccountStatus {
    const binding = this.bindings.get();
    if (binding === undefined) return { phase: "idle" };
    return {
      phase: this.runtime?.phase ?? "offline",
      accountId: binding.accountId,
      userId: binding.userId || undefined,
      boundAt: binding.boundAt,
      ...(this.runtime?.error ? { error: this.runtime.error } : {}),
      ...(this.runtime?.lastInboundAt === undefined ? {} : { lastInboundAt: this.runtime.lastInboundAt }),
      ...(this.runtime?.historySync === undefined ? {} : { historySync: this.runtime.historySync.status() }),
    };
  }

  /** Return the account state plus the SDK enablement state for one local DSH session. */
  status(sessionId: string, accountStatus = this.accountStatus()): HermitKitSessionStatus {
    const enabled = Boolean(this.runtime?.client.getSessionId(sessionId));
    return {
      sessionId, enabled, ...accountStatus,
      ...(this.runtime?.historySync === undefined ? {} : { historySync: this.runtime.historySync.status(sessionId) }),
    };
  }

  async enableSessionId(sessionId: string): Promise<HermitKitSessionStatus> {
    const localSessionId = sessionId.trim();
    if (!(await this.catalog.has(localSessionId))) throw new Error("所选 DSH 会话不存在或不是普通会话。");
    const client = this.requireClient();
    await client.enableSessionId(localSessionId);
    return this.status(localSessionId);
  }

  async disableSessionId(sessionId: string): Promise<HermitKitSessionStatus> {
    const localSessionId = sessionId.trim();
    if (!(await this.catalog.has(localSessionId))) throw new Error("所选 DSH 会话不存在或不是普通会话。");
    const client = this.requireClient();
    await client.disableSessionId(localSessionId);
    return this.status(localSessionId);
  }

  /** Enable every ordinary DSH session after a new account binding. */
  async enableAllSessions(): Promise<void> {
    const client = this.requireClient();
    const sessions = await this.catalog.list();
    for (const session of sessions) {
      await client.enableSessionId(session.id);
    }
  }

  /**
   * Inject a control message into the SDK and capture the plugin's response.
   * For sync_msgs the call also waits for the background upload, so both the
   * `start` and the final `finish` response are returned.
   */
  async debugControlCommand(from: string, text: string, contextToken?: string): Promise<HermitKitDebugResult> {
    const sender = from.trim();
    if (!sender) throw new Error("调试消息的发送方不能为空。");
    const command = text.trim();
    if (!command) throw new Error("控制命令不能为空。");
    if (command.length > 64 * 1024) throw new Error("控制命令不能超过 64 KiB。");
    const normalizedContextToken = contextToken?.trim();
    return this.requireClient().debugControlMessage({
      from: sender,
      text: command,
      ...(normalizedContextToken ? { contextToken: normalizedContextToken } : {}),
      waitForBackground: isSyncMsgsCommand(command),
    });
  }

  /** Route a simulated protocol message to the bound DSH agent and capture its output. */
  async debugMessage(
    from: string,
    sessionId: string,
    text: string,
    contextToken?: string,
  ): Promise<HermitKitMessageDebugResult> {
    const { localSessionId, inbound } = this.prepareDebugMessage(from, sessionId, text, contextToken);
    const outbound = new DebugOutboundClient();
    await this.bridge.handle(inbound, outbound, {
      recordClientId: false, clientIdScope: this.runtime!.clientIdScope(sessionId),
    });
    return { localSessionId, outbound: outbound.messages };
  }

  /** Start an Agent debug message without waiting for the DSH turn to finish. */
  startDebugMessage(
    from: string,
    sessionId: string,
    text: string,
    contextToken?: string,
  ): HermitKitMessageDebugStart {
    const { localSessionId, inbound } = this.prepareDebugMessage(from, sessionId, text, contextToken);
    const debugId = `debug-${randomUUID()}`;
    const outbound = new DebugOutboundClient();
    const job: DebugMessageJob = { localSessionId, outbound, done: false };
    this.debugMessageJobs.set(debugId, job);

    const task = this.bridge.handle(inbound, outbound, {
      recordClientId: false, clientIdScope: this.runtime!.clientIdScope(sessionId),
    });
    this.tasks.add(task);
    void task.then(
      () => this.finishDebugMessage(debugId, job),
      (error: unknown) => this.finishDebugMessage(debugId, job, error),
    ).finally(() => this.tasks.delete(task));

    return { debugId, localSessionId, cursor: 0 };
  }

  /** Return newly captured Agent debug output after the supplied cursor. */
  pollDebugMessage(debugId: string, cursor: number): HermitKitMessageDebugPoll {
    const normalizedDebugId = debugId.trim();
    if (!normalizedDebugId || normalizedDebugId.length > 256) throw new Error("调试任务 ID 无效。");
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("调试消息游标无效。");
    const job = this.debugMessageJobs.get(normalizedDebugId);
    if (job === undefined) throw new Error("调试任务不存在或已过期。");
    if (cursor > job.outbound.messages.length) throw new Error("调试消息游标已失效。");
    const outbound = job.outbound.messages.slice(cursor);
    const nextCursor = cursor + outbound.length;
    return {
      debugId: normalizedDebugId,
      localSessionId: job.localSessionId,
      cursor: nextCursor,
      done: job.done,
      outbound,
      ...(job.error === undefined ? {} : { error: job.error }),
    };
  }

  /**
   * Export one protocol session's history and upload it directly, bypassing
   * cmd_session. Uses the same export, ordering and batching as sync_msgs, and
   * stops at the first failing batch.
   */
  async debugSyncHistory(sessionId: string, dryRun = false): Promise<HermitKitHistorySyncDebugResult> {
    const protocolSessionId = sessionId.trim();
    if (!protocolSessionId || protocolSessionId === CONTROL_SESSION_ID) {
      throw new Error("请填写已启用的普通协议 session_id。");
    }
    const client = this.requireClient();
    const localSessionId = client.getLocalSessionId(protocolSessionId);
    if (!localSessionId) throw new Error("该协议 session_id 未绑定或未启用 DSH 会话。");
    const historyExporter = this.runtime!.historyExporter;
    return runHistorySyncDebug({
      sessionId: protocolSessionId,
      localSessionId,
      exportMessages: () => historyExporter.export(localSessionId),
      upload: (batch, onExchange) => client.importHistoryMsgs(protocolSessionId, batch, { onExchange }),
      curl: {
        buildRequest: (batch) => client.buildImportHistoryRequest(protocolSessionId, batch),
        dryRun,
      },
    });
  }

  async dispose(): Promise<void> {
    if (!this.active) return;
    this.active = false;
    this.stopAgentCreated();
    this.stopSessionEvents();
    await this.queue;
    const runtime = this.runtime;
    this.runtime = undefined;
    if (runtime !== undefined) {
      await runtime.historySync?.stop();
      await runtime.client.stop();
    }
    await Promise.allSettled([...this.tasks]);
    await this.bridge.dispose();
    this.debugMessageJobs.clear();
    const handles = [...this.createdAgentHandles].reverse();
    this.createdAgentHandles.clear();
    await Promise.allSettled(handles.map((handle) => handle.dispose()));
  }

  private async reconcileNow(): Promise<void> {
    if (!this.active) return;
    const binding = this.bindings.get();
    if (this.runtime !== undefined && (binding === undefined
      || binding.accountId !== this.runtime.binding.accountId
      || binding.boundAt !== this.runtime.binding.boundAt
      || binding.userId !== this.runtime.binding.userId)) {
      const current = this.runtime;
      this.runtime = undefined;
      await current.historySync?.stop();
      await current.client.stop();
    }
    if (binding !== undefined && this.runtime === undefined) await this.start(binding);
  }

  private async start(binding: HermitKitBinding): Promise<void> {
    let client: HermitKitClient;
    let identity = binding;
    const clientIdScope = (sessionId: string): string => messageClientIdScope(identity, sessionId);
    // Each SDK client retains its binding's exporter while old background jobs drain.
    const historyExporter = new HistoryExporter(this.ctx, this.inboundClientIds,
      (id) => clientIdScope(client.getSessionId(id)));
    const clientOptions = {
      accountId: binding.accountId,
      userId: binding.userId.trim() || undefined,
      baseUrl: this.options.baseUrl,
      ...(this.options.appBaseUrl ? { appBaseUrl: this.options.appBaseUrl } : {}),
      ...(this.options.stateDir ? { stateDir: this.options.stateDir } : {}),
      botAgent: this.options.botAgent,
      sessionProvider: this.createSessionProvider(historyExporter),
    };
    client = createHermitKitClient({ ...clientOptions, allowFrom: [binding.userId.trim()] });
    // Client construction selects the SDK state directory and canonical account id.
    identity = { ...binding, accountId: client.accountId,
      userId: binding.userId.trim() || loadHermitKitAccount(client.accountId)?.userId?.trim() || "" };
    if (identity.userId && identity.userId !== binding.userId.trim()) {
      client = createHermitKitClient({ ...clientOptions, accountId: client.accountId, userId: identity.userId, allowFrom: [identity.userId] });
    }
    const runtime: RuntimeEntry = { binding, client, historyExporter, clientIdScope, phase: "starting" };
    this.runtime = runtime;
    const isCurrent = (): boolean => {
      const current = this.bindings.get();
      return this.active && this.runtime === runtime && current?.accountId === binding.accountId
        && current.userId === binding.userId && current.boundAt === binding.boundAt;
    };
    if (!client.configured) {
      runtime.phase = "error";
      runtime.error = "该账号的登录凭据不存在，请重新绑定。";
      return;
    }
    if (!identity.userId.trim()) {
      runtime.phase = "error";
      runtime.error = "绑定账号缺少用户信息，请重新绑定。";
      return;
    }
    const outbound: OutboundClient = {
      createStream: (to, options) => client.createStream(to, options),
      sendText: (to, text, options) => client.sendText(to, text, options),
      sendItem: (to, item, options) => sendMessageHermitKit({
        to, item, clientId: options.clientId, sessionId: options.sessionId, rootId: options.rootId,
        opts: { baseUrl: client.account.baseUrl, token: client.token,
          contextToken: options.contextToken ?? client.getContextToken(to) },
        caller: "dsh-native-fallback",
      }),
      completeTurn: (to, options) => {
        if (isCurrent() && client.getLocalSessionId(options.sessionId) !== undefined) {
          client.completeTurn(to, options);
        }
      },
    };
    try {
      await client.start({
        onMessage: (message) => {
          if (!isCurrent()) return;
          const from = message.from.trim();
          if (from !== identity.userId) return;
          if (message.localSessionId === undefined || message.sessionId === undefined) {
            // Messages without an explicit protocol session cannot be routed
            // safely once one account owns multiple DSH sessions.
            return;
          }
          runtime.lastInboundAt = Date.now();
          const task = this.bridge.handle(message, outbound, {
            clientIdScope: clientIdScope(message.sessionId),
            isCurrent,
          });
          this.tasks.add(task);
          void task.catch(this.onError).finally(() => this.tasks.delete(task));
        },
        onStatus: (status) => {
          if (this.runtime !== runtime) return;
          // Most monitor status frames report poll activity only and omit
          // `running`; they must not be interpreted as an offline transition.
          if (status.running !== undefined) runtime.phase = status.running ? "online" : "offline";
          if (status.lastEventAt !== undefined && status.lastEventAt !== null) runtime.lastInboundAt = status.lastEventAt;
        },
        onError: (error) => {
          if (this.runtime !== runtime) return;
          runtime.phase = "error";
          runtime.error = error instanceof Error ? error.message : "频道监听异常停止。";
          this.onError(error);
        },
      });
      if (this.active && this.runtime === runtime) {
        runtime.phase = "online";
        runtime.historySync = new HistorySynchronizer({
          binding, bindings: this.bindings, client, catalog: this.catalog, exporter: historyExporter,
          isCurrent,
          canSyncSession: (id) => {
            if (!this.protocolManagedSessions.has(id)) return true;
            if (!client.getSessionId(id)) return false;
            this.protocolManagedSessions.delete(id);
            return true;
          },
          onError: this.onError,
        });
        runtime.historySync.start();
      }
    } catch (error) {
      runtime.phase = "error";
      runtime.error = error instanceof Error ? error.message : "频道监听启动失败。";
      this.onError(error);
    }
  }

  private requireClient(): HermitKitClient {
    if (this.bindings.get() === undefined || this.runtime === undefined) {
      throw new Error("请先绑定频道账号。");
    }
    if (!this.runtime.client.configured) {
      throw new Error("该账号的登录凭据不存在，请重新绑定。");
    }
    return this.runtime.client;
  }

  private async enableNewSession(localSessionId: string): Promise<void> {
    const runtime = this.runtime;
    if (!this.active || runtime === undefined || !runtime.client.configured
      || this.protocolManagedSessions.has(localSessionId)) return;
    await runtime.client.enableSessionId(localSessionId);
  }

  private prepareDebugMessage(
    from: string,
    sessionId: string,
    text: string,
    contextToken?: string,
  ): { readonly localSessionId: string; readonly inbound: InboundMessage } {
    const sender = from.trim();
    if (!sender) throw new Error("调试消息的发送方不能为空。");
    const protocolSessionId = sessionId.trim();
    if (!protocolSessionId || protocolSessionId === CONTROL_SESSION_ID) {
      throw new Error("请填写已启用的普通协议 session_id。");
    }
    const messageText = text.trim();
    if (!messageText) throw new Error("调试消息内容不能为空。");
    if (messageText.length > 64 * 1024) throw new Error("调试消息不能超过 64 KiB。");

    const client = this.requireClient();
    const localSessionId = client.getLocalSessionId(protocolSessionId);
    if (!localSessionId) throw new Error("该协议 session_id 未绑定或未启用 DSH 会话。");

    return {
      localSessionId,
      inbound: {
        from: sender,
        sessionId: protocolSessionId,
        localSessionId,
        text: messageText,
        media: [],
        ...(contextToken?.trim() ? { contextToken: contextToken.trim() } : {}),
        raw: {
          from_user_id: sender,
          session_id: protocolSessionId,
          item_list: [],
        },
        ts: Date.now(),
      },
    };
  }

  private finishDebugMessage(debugId: string, job: DebugMessageJob, error?: unknown): void {
    if (this.debugMessageJobs.get(debugId) !== job) return;
    job.done = true;
    if (error !== undefined) {
      job.error = error instanceof Error ? error.message : String(error);
      this.onError(error);
    }
    const cleanup = setTimeout(() => {
      if (this.debugMessageJobs.get(debugId) === job) this.debugMessageJobs.delete(debugId);
    }, 5 * 60 * 1000);
    cleanup.unref?.();
  }

  private async accessForSession(localSessionId: string): Promise<SessionAccess> {
    const id = SessionId(localSessionId);
    const live = this.ctx.sessions.get(id);
    const livePreset = live === undefined ? undefined : this.ctx.permissionPresets.current(live);
    if (livePreset === "read-only" || livePreset === "workspace-write" || livePreset === "danger-full-access") {
      return accessForPreset(livePreset);
    }
    using observation = await this.ctx.sessionQuery.observeSession(id);
    const currentPreset = livePreset ?? observation.projections?.values.permissions?.currentValue;
    const sandboxMode = [...observation.events]
      .reverse()
      .map((event) => event as unknown as { type: string; data?: { mode?: unknown } })
      .find((event) => event.type === "sandbox/mode")?.data?.mode;
    return accessForPreset(currentPreset, typeof sandboxMode === "string" ? sandboxMode : undefined);
  }
}

function isSyncMsgsCommand(text: string): boolean {
  try {
    const parsed = JSON.parse(text) as { action?: unknown };
    return parsed?.action === SessionControlAction.SYNC_MSGS;
  } catch {
    return false;
  }
}

function presetForAccess(access: SessionAccess): string {
  switch (access) {
    case SessionAccess.READ_ONLY:
      return "read-only";
    case SessionAccess.WORKSPACE_WRITE:
      return "workspace-write";
    case SessionAccess.FULL_ACCESS:
      return "danger-full-access";
    default:
      throw new Error(`unsupported session access level: ${String(access)}`);
  }
}

function accessForPreset(preset: string | undefined, sandboxMode?: string): SessionAccess {
  switch (preset) {
    case "read-only":
      return SessionAccess.READ_ONLY;
    case "workspace-write":
      return SessionAccess.WORKSPACE_WRITE;
    case "danger-full-access":
      return SessionAccess.FULL_ACCESS;
    default:
      switch (sandboxMode) {
        case "workspace-write":
          return SessionAccess.WORKSPACE_WRITE;
        case "danger-full-access":
          return SessionAccess.FULL_ACCESS;
        default:
          // A custom permission bundle cannot be represented by the three-level
          // channel protocol; report the least-privileged level conservatively.
          return SessionAccess.READ_ONLY;
      }
  }
}
