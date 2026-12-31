import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context, type Plugin } from "@deepseek-ai/cordis";
import Group from "@deepseek-ai/cordis-plugin-group";
import Loader from "@deepseek-ai/cordis-plugin-loader";
import AgentRegistry, { installModelSelection } from "@deepseek-ai/dsh-agent";
import AgentDefaultModel from "@deepseek-ai/dsh-agent-default-model";
import AgentLoop from "@deepseek-ai/dsh-agent-loop";
import AgentPresetRegistry from "@deepseek-ai/dsh-agent-preset-registry";
import type { ConnectionFetchRoute } from "@deepseek-ai/dsh-client-connection";
import LlmRuntime, { LlmAdapter, ReasoningEffortId, ToolCallId, type GenerateOptions, type LlmResolvedModelInfo, type StreamChunk } from "@deepseek-ai/dsh-llm";
import PermissionPresets from "@deepseek-ai/dsh-permission-presets";
import { scopeOf } from "@deepseek-ai/dsh-scope";
import SessionStore, { SessionId } from "@deepseek-ai/dsh-session";
import * as JsonlPersistence from "@deepseek-ai/dsh-session-persistence-jsonl";
import SessionProjectionRegistry from "@deepseek-ai/dsh-session-projection";
import SessionQuery from "@deepseek-ai/dsh-session-query-sqlite";
import ShellExecutor, { type ShellExecRequest, type ShellExecSpec, type ShellExecution } from "@deepseek-ai/dsh-shell";
import Storage from "@deepseek-ai/dsh-storage";
import * as StorageDomain from "@deepseek-ai/dsh-storage-domain";
import * as StorageJson from "@deepseek-ai/dsh-storage-json";
import SystemPrompt from "@deepseek-ai/dsh-system-prompt";
import ToolRuntime from "@deepseek-ai/dsh-tools";
import UserApproval from "@deepseek-ai/dsh-user-approval";
import WorkspaceRegistry from "@deepseek-ai/dsh-workspace";
import { configureStateDir, saveHermitKitAccount, HermitKitClient, type InboundMessage, type SessionProvider, type HermitKitClientOptions } from "@hermitkit/hermitkit-channel-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BindingStore } from "./binding-store.js";
import { DshAdapter, type TurnProgress } from "./dsh-adapter.js";
import { HistoryExporter } from "./history-exporter.js";
import { messageClientIdScope } from "./message-client-id.js";
import * as Connector from "./index.js";
import { RuntimeManager } from "./runtime-manager.js";
import { SessionCatalog } from "./session-catalog.js";
import type { HermitKitDebugResult } from "./types.js";

const sdkFactory = vi.hoisted(() => vi.fn());
// DSH 0.2.0 exports a class; 0.2.1 exports the function plugin namespace.
const jsonlPlugin = "default" in JsonlPersistence
  ? JsonlPersistence.default as Plugin<JsonlPersistence.Config>
  : JsonlPersistence;
vi.mock("@hermitkit/hermitkit-channel-sdk", async (load) => ({
  ...await load<typeof import("@hermitkit/hermitkit-channel-sdk")>(),
  createHermitKitClient: sdkFactory,
}));

/** External model, OS execution and channel networking are fixtures; DSH composition is real. */
class ScriptedModel extends LlmAdapter {
  readonly requests: GenerateOptions[] = [];
  constructor(private readonly responses: readonly StreamChunk[][], private readonly models: readonly LlmResolvedModelInfo[] = []) { super(); }
  private next = 0;
  override async listModels() { return [...this.models]; }
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return this.models.find((entry) => entry.provider === provider && entry.id === model) ?? { provider, id: model, name: model };
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options);
    const response = this.responses[this.next++];
    if (response === undefined) throw new Error("script exhausted");
    for (const chunk of response) yield chunk;
  }
}

class FixtureShell extends ShellExecutor {
  override get sandboxMode(): "workspace-write" { return "workspace-write"; }
  override resolve(_request: ShellExecRequest): ShellExecSpec { throw new Error("no OS command expected"); }
  override async execute(_spec: ShellExecSpec): Promise<ShellExecution> { throw new Error("no OS command expected"); }
}

function answer(text: string): StreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    { type: "text-delta", index: 0, text },
    { type: "block-end", index: 0, block: { type: "text", text } },
    { type: "finish", reason: { kind: "stop" } },
  ];
}

function toolCall(): StreamChunk[] {
  return [
    { type: "block-start", index: 0, blockType: "tool-call" },
    { type: "block-end", index: 0, block: { type: "tool-call", id: ToolCallId("bash-call"), name: "Bash", arguments: "{}" } },
    { type: "finish", reason: { kind: "tool-calls" } },
  ];
}

function inbound(text: string): InboundMessage {
  return { from: "fixture-user", text, media: [], raw: { client_id: `fixture:${text}` } };
}

const disposers: (() => Promise<void>)[] = [];
const homes: string[] = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0).reverse()) await dispose();
  vi.restoreAllMocks();
  sdkFactory.mockReset();
  configureStateDir(undefined);
  for (const directory of homes.splice(0)) await rm(directory, { recursive: true, force: true });
});

function channel() {
  let provider: SessionProvider | undefined;
  let onMessage: ((message: InboundMessage) => void) | undefined;
  const mappings = new Map<string, { sessionId: string; enabled: boolean }>();
  const persisted = vi.fn(async (_params: { clientId: string }) => {});
  const client = {
    configured: true,
    accountId: "fixture-account",
    start: vi.fn(async (options?: { onMessage?: (message: InboundMessage) => void }) => { onMessage = options?.onMessage; }),
    stop: vi.fn(async () => {}),
    getSessionId: (id: string) => mappings.get(id)?.enabled ? mappings.get(id)!.sessionId : "",
    getLocalSessionId: (sessionId: string) => [...mappings].find(([, value]) => value.enabled && value.sessionId === sessionId)?.[0],
    enableSessionId: vi.fn(async (id: string) => {
      const value = mappings.get(id) ?? { sessionId: "protocol-" + id, enabled: true };
      value.enabled = true;
      mappings.set(id, value);
      return value.sessionId;
    }),
    disableSessionId: vi.fn(async (id: string) => { const value = mappings.get(id); if (value) value.enabled = false; }),
    importHistoryMsgs: vi.fn(async () => 0),
    createStream: vi.fn(async () => ({
      sendThinking: async () => {}, sendResult: async () => ({ messageId: "fixture-result" }),
      sendToolCallStart: async () => {}, sendToolCallResult: async () => {},
      persistItem: persisted, end: async () => {}, abort: async () => {},
    })),
    sendText: vi.fn(async () => ({ messageId: "fixture-fallback" })),
    completeTurn: vi.fn(),
  };
  sdkFactory.mockImplementation((options: HermitKitClientOptions) => {
    client.accountId = options.accountId ?? "fixture-account";
    provider = options.sessionProvider;
    return client as unknown as HermitKitClient;
  });
  return { client, mappings, persisted, provider: () => provider!, emit: (message: InboundMessage) => onMessage!(message) };
}

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hermitkit-dsh-020-"));
  homes.push(directory);
  return directory;
}

async function harness(directory: string, responses: StreamChunk[][], defaultPreset = "standard", models: readonly LlmResolvedModelInfo[] = []) {
  const ctx = new Context();
  disposers.push(() => ctx.fiber.dispose());
  await ctx.plugin(Loader);
  ctx.loader.builtins.group = Group;
  ctx.loader.builtins["hermitkit-fixture-tools"] = {
    inject: ["tools"],
    apply(child: Context) {
      child.tools.register({
        name: "bash",
        description: "fixture bash in a preset scope",
        parameters: { type: "object", properties: {}, additionalProperties: false },
        output: { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] },
        execute: async () => "workspace output",
      });
    },
  };
  await ctx.plugin(LlmRuntime);
  const model = new ScriptedModel(responses, models);
  ctx.llm.registerAdapter(["fixture"], model);
  await ctx.plugin(jsonlPlugin, { root: join(directory, "sessions"), compression: "none" });
  await ctx.plugin(SessionStore);
  await ctx.plugin(SessionProjectionRegistry);
  await ctx.plugin(SessionQuery, { path: ":memory:", openAt: "never" });
  await ctx.plugin(SystemPrompt, {});
  await ctx.plugin(ToolRuntime);
  if ("setExecutor" in ctx.tools) await ctx.plugin(await import("@deepseek-ai/dsh-tool-executor-native"));
  await ctx.plugin(AgentRegistry);
  await ctx.plugin(AgentLoop, { agents: [] });
  await ctx.plugin(AgentDefaultModel, { provider: "fixture", model: "fixture-model" });
  await ctx.plugin(AgentPresetRegistry, { default: defaultPreset });
  await ctx.plugin({
    inject: ["agentPresets"],
    async *apply(child: Context) {
      yield await child.agentPresets.register({ id: "standard", plugins: [{ name: "cordis:hermitkit-fixture-tools" }] });
      yield await child.agentPresets.register({ id: "minimal", plugins: [] });
    },
  });
  await ctx.plugin(FixtureShell);
  await ctx.plugin(UserApproval);
  await ctx.plugin(PermissionPresets);
  await ctx.plugin(Storage);
  await ctx.plugin(StorageJson, { root: join(directory, "storages") });
  await ctx.plugin(StorageDomain, { backend: "json" });
  await ctx.plugin(WorkspaceRegistry);
  const bindings = await BindingStore.open(ctx.storageDomain, directory);
  disposers.push(() => bindings.close());
  const catalog = new SessionCatalog(ctx);
  const runtime = new RuntimeManager(ctx, bindings, catalog, {
    baseUrl: "https://hermitkit.weixin.qq.com",
    stateDir: join(directory, "sdk"),
    botAgent: "DSHHermitKit/test",
    turnTimeoutMs: 2_000,
  }, (error) => { throw error; });
  disposers.push(() => runtime.dispose());
  const bridge = new DshAdapter(ctx, 2_000);
  disposers.push(() => bridge.dispose());
  return { ctx, bindings, catalog, runtime, bridge, model };
}

describe("HermitKit with the published DSH runtime", () => {
  const models: LlmResolvedModelInfo[] = [
    { provider: "fixture", id: "fixture-model", name: "Default model", reasoning: {
      efforts: ["low", "high"].map((id) => ({ id: ReasoningEffortId(id), name: id })), defaultEffort: ReasoningEffortId("low"),
    } },
    { provider: "fixture", id: "other-model", name: "Other model", reasoning: {
      efforts: ["standard", "ultra"].map((id) => ({ id: ReasoningEffortId(id), name: id })), defaultEffort: ReasoningEffortId("standard"),
    } },
  ];

  it("exposes model capabilities and applies model/effort creation options to real DSH requests", async () => {
    const directory = await home();
    const { ctx, catalog, bindings, runtime, model } = await harness(directory, [answer("selected reply")], "standard", models);
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    await bindings.bind({ accountId: "fixture-account", userId: "user", boundAt: 1 });
    await runtime.reconcile();
    expect(await sdk.provider().getModelInfo!()).toMatchObject({ defaultModel: "fixture/fixture-model", models: [
      { id: "fixture/fixture-model", reasoningLevels: ["low", "high"], defaultReasoningLevel: "low" },
      { id: "fixture/other-model", reasoningLevels: ["standard", "ultra"], defaultReasoningLevel: "standard" },
    ] });
    const id = await sdk.provider().createSession(join(directory, "chosen"), { model: "fixture/other-model", reasoningLevel: "ultra" });
    sdk.mappings.set(id, { sessionId: "chosen-protocol", enabled: true });
    expect((await sdk.provider().listSession()).find((entry) => entry.localSessionId === id)).toMatchObject({ model: "fixture/other-model", reasoningLevel: "ultra" });
    sdk.emit({ ...inbound("use chosen model"), from: "user", localSessionId: id, sessionId: "chosen-protocol" });
    await vi.waitFor(() => expect(model.requests).toHaveLength(1));
    await ctx.agents.get(SessionId(id))!.whenIdle();
    expect(model.requests[0]).toMatchObject({ provider: "fixture", model: "other-model", reasoningEffort: "ultra" });
    expect(sdk.client.sendText).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(sdk.client.completeTurn).toHaveBeenCalledExactlyOnceWith("user", { sessionId: "chosen-protocol" }));
  });

  it("uses defaults for omitted creation fields and rejects levels unsupported by the chosen model", async () => {
    const directory = await home();
    const { ctx, runtime, bridge, model } = await harness(directory, [answer("default"), answer("model default"), answer("effort only")], "standard", models);
    const cases = [
      { options: undefined, model: "fixture-model", effort: "low" },
      { options: { model: "fixture/other-model" }, model: "other-model", effort: "standard" },
      { options: { reasoningLevel: "high" }, model: "fixture-model", effort: "high" },
    ];
    for (const [index, entry] of cases.entries()) {
      const id = await runtime.createSession(join(directory, String(index)), false, entry.options);
      await bridge.send(id, inbound(`request ${index}`), () => undefined);
      await ctx.agents.get(SessionId(id))!.whenIdle();
      expect(model.requests[index]).toMatchObject({ model: entry.model, reasoningEffort: entry.effort });
    }
    await expect(runtime.createSession(join(directory, "invalid"), false, { model: "fixture/other-model", reasoningLevel: "high" })).rejects.toThrow("不支持思考等级");
    expect(model.requests).toHaveLength(3);
  });

  it("persists a blank session's explicit selection and restores it after the global default changes", async () => {
    const directory = await home();
    const first = await harness(directory, [], "standard", models);
    const id = await first.runtime.createSession(join(directory, "persisted"), false,
      { model: "fixture/other-model", reasoningLevel: "ultra" });
    await first.bridge.dispose(); await first.runtime.dispose(); await first.bindings.close(); await first.ctx.fiber.dispose();
    const restarted = await harness(directory, [answer("restored")], "minimal", models);
    vi.spyOn(restarted.ctx.agentDefaultModel, "currentSelection").mockReturnValue({ provider: "fixture", model: "fixture-model", reasoningEffort: ReasoningEffortId("low") });
    await restarted.bridge.send(id, inbound("restore blank"), () => undefined);
    await restarted.ctx.agents.get(SessionId(id))!.whenIdle();
    expect(restarted.model.requests[0]).toMatchObject({ model: "other-model", reasoningEffort: "ultra" });
  });

  it("handles model listing and creation through the injected Host entry and real SDK debug route", async () => {
    const directory = await home();
    const { ctx, bindings } = await harness(directory, [], "standard", models);
    await bindings.bind({ accountId: "fixture-account", userId: "fixture-user", boundAt: 1 });
    await bindings.close();
    ctx.provide("profileContext", {
      name: "web", dir: directory, patchPath: join(directory, "cordis.patch.yml"),
      installAnchor: directory, cwd: directory, home: directory,
      startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
    });
    const registerRpc = vi.fn((_route: ConnectionFetchRoute) => async () => {});
    ctx.provide("connection", { fetch: { register: registerRpc } } as unknown as Context["connection"]);
    ctx.provide("attachments", {} as Context["attachments"]);
    ctx.provide("sessionController", { list: async () => ({ items: [] }) } as unknown as Context["sessionController"]);
    ctx.provide("webServer", {} as Context["webServer"]);
    // Keep networking outside this regression; plugin injection and SDK command handling are real.
    vi.spyOn(HermitKitClient.prototype, "start").mockResolvedValue();
    vi.spyOn(HermitKitClient.prototype, "stop").mockResolvedValue();
    vi.spyOn(SessionCatalog.prototype, "listForHistorySync").mockResolvedValue([]);
    sdkFactory.mockImplementation((options: HermitKitClientOptions) => new HermitKitClient({ ...options, token: "fixture-token" }));
    const mounted = await ctx.plugin(Connector, { ...Connector.Config(), showDebug: true, stateDir: join(directory, "sdk") });
    const route = registerRpc.mock.calls[0]![0];
    const command = async (request: object) => {
      const response = await route.fetch(new Request("http://localhost/api/hermitkit", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ type: "client-request", rpcId: "models", method: "hermitkit", payload: {
          endpoint: "debug_control", payload: { from: "debug-user", text: JSON.stringify(request) },
        } }),
      }));
      const envelope = await response.json() as { result: { ok: boolean; value: HermitKitDebugResult } };
      expect(envelope.result).toMatchObject({ ok: true, value: { handled: true, outbound: [
        { to: "debug-user", sessionId: "cmd_session" },
      ] } });
      return JSON.parse(envelope.result.value.outbound[0].text);
    };
    try {
      const listed = await command({ action: "list_session" });
      expect(listed).toMatchObject({ ret: 0, errmsg: "", model_info: { default_model: "fixture/fixture-model", models: [
        { id: "fixture/fixture-model", reasoning_levels: ["low", "high"] },
        { id: "fixture/other-model", reasoning_levels: ["standard", "ultra"] },
      ] } });
      expect(await command({ action: "list_session", digest: listed.digest })).toEqual({
        action: "list_session_resp", ret: 0, errmsg: "", digest: listed.digest, sessions: [], workspaces: [],
      });
      expect(await command({ action: "create_session", sessionid: "debug-selected", work_dir: join(directory, "selected"),
        model: "fixture/other-model", reasoning_level: "ultra" })).toMatchObject({ ret: 0, sessionid: "debug-selected" });
      expect(await command({ action: "list_session" })).toMatchObject({ ret: 0, sessions: [
        { sessionid: "debug-selected", model: "fixture/other-model", reasoning_level: "ultra" },
      ] });
      expect(await command({ action: "set_model", sessionid: "debug-selected", model: "fixture/fixture-model", reasoning_level: "high" }))
        .toMatchObject({ action: "set_model_resp", ret: 0, sessionid: "debug-selected" });
      expect(await command({ action: "list_session" })).toMatchObject({ ret: 0, sessions: [
        { sessionid: "debug-selected", model: "fixture/fixture-model", reasoning_level: "high" },
      ] });
    } finally {
      await mounted.dispose();
    }
  });

  it("updates the next request alongside native selection hooks without changing another session or the default", async () => {
    const directory = await home();
    const { ctx, runtime, bridge, model } = await harness(directory,
      [answer("first"), answer("updated"), answer("level default"), answer("other session")], "standard", models);
    const id = await runtime.createSession(join(directory, "updated"));
    const other = await runtime.createSession(join(directory, "unchanged"));
    await bridge.send(id, inbound("before model change"), () => {});
    const agent = ctx.agents.get(SessionId(id))!;
    await agent.whenIdle();
    // Legacy native entry points keep a cached selection in their hook.
    // Modern agents already installed the native hook during creation.
    const modernModelSelection = Reflect.has(agent, "model");
    if (!modernModelSelection) {
      const installLegacy = installModelSelection as (context: Context, state: { current: { provider: string; model: string; reasoningEffort: ReasoningEffortId }; assembled: undefined }) => void;
      installLegacy(agent.ctx, { current: { provider: "fixture", model: "fixture-model", reasoningEffort: ReasoningEffortId("low") }, assembled: undefined });
    }
    const saveDefault = vi.spyOn(ctx.agentDefaultModel, "saveSelection");
    await bridge.setModel(id, { model: "fixture/other-model", reasoningLevel: "ultra" });
    await bridge.send(id, inbound("after model change"), () => {});
    await agent.whenIdle();
    expect(model.requests[1]).toMatchObject({ model: "other-model", reasoningEffort: "ultra" });
    if (modernModelSelection) {
      expect(model.requests[1]!.messages.filter(message => message.role === "user" && message.source?.kind === "model-selection")).toHaveLength(1);
    }
    await bridge.setModel(id, { model: "fixture/other-model" });
    await bridge.send(id, inbound("reset effort"), () => {});
    await agent.whenIdle();
    expect(model.requests[2]).toMatchObject({ model: "other-model", reasoningEffort: "standard" });
    await bridge.send(other, inbound("keep original"), () => {});
    await ctx.agents.get(SessionId(other))!.whenIdle();
    expect(model.requests[3]).toMatchObject({ model: "fixture-model", reasoningEffort: "low" });
    expect(saveDefault).not.toHaveBeenCalled();
    await expect(bridge.setModel(id, { model: "fixture/other-model", reasoningLevel: "high" })).rejects.toThrow("不支持思考等级");
  });

  it("restores a model update made after the last request and before a host restart", async () => {
    const directory = await home();
    const first = await harness(directory, [answer("before restart")], "standard", models);
    const id = await first.runtime.createSession(join(directory, "pending selection"));
    await first.bridge.send(id, inbound("initial"), () => {});
    await first.ctx.agents.get(SessionId(id))!.whenIdle();
    await first.bridge.setModel(id, { model: "fixture/other-model", reasoningLevel: "ultra" });
    await first.bridge.dispose(); await first.runtime.dispose(); await first.bindings.close(); await first.ctx.fiber.dispose();
    const restarted = await harness(directory, [answer("after restart")], "standard", models);
    await restarted.bridge.send(id, inbound("use pending selection"), () => {});
    await restarted.ctx.agents.get(SessionId(id))!.whenIdle();
    expect(restarted.model.requests[0]).toMatchObject({ model: "other-model", reasoningEffort: "ultra" });
  });

  it("mounts the Host entry and drains runtime work before closing durable binding storage", async () => {
    const directory = await home();
    const { ctx, bindings } = await harness(directory, []);
    await bindings.close();
    // The launcher facts and browser transport are external Host boundaries.
    ctx.provide("profileContext", {
      name: "web", dir: directory, patchPath: join(directory, "cordis.patch.yml"),
      installAnchor: directory, cwd: directory, home: directory,
      startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
    });
    const unregisterRpc = vi.fn(async () => {});
    const registerRpc = vi.fn((_route: ConnectionFetchRoute) => unregisterRpc);
    ctx.provide("connection", { fetch: { register: registerRpc } } as unknown as Context["connection"]);
    const mounted = await ctx.plugin({
      name: "hermitkit-host-lifecycle",
      inject: Connector.inject.filter((service) => !["attachments", "sessionController", "webServer"].includes(service)),
      apply: (child: Context) => Connector.apply(child, { ...Connector.Config(), stateDir: join(directory, "sdk") }),
    });
    const route = registerRpc.mock.calls[0]![0];
    expect(route.path).toBe("/api/hermitkit");
    const response = await route.fetch(new Request("http://localhost/api/hermitkit", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: "binding-status", method: "hermitkit", payload: { endpoint: "status", payload: {} } }),
    }));
    expect(await response.json()).toMatchObject({
      type: "server-response", rpcId: "binding-status", result: { ok: true, value: { phase: "idle" } },
    });
    const malformed = await route.fetch(new Request("http://localhost/api/hermitkit", { method: "POST", body: "{" }));
    expect(malformed.status).toBe(400);
    const order: string[] = [];
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const stopping = new Promise<void>((resolve) => { entered = resolve; });
    const disposeRuntime = RuntimeManager.prototype.dispose;
    const closeBindings = BindingStore.prototype.close;
    vi.spyOn(RuntimeManager.prototype, "dispose").mockImplementation(async function (this: RuntimeManager) {
      order.push("runtime-stopping");
      entered();
      await blocked;
      await disposeRuntime.call(this);
      order.push("runtime-drained");
    });
    vi.spyOn(BindingStore.prototype, "close").mockImplementation(async function (this: BindingStore) {
      order.push("storage-closed");
      await closeBindings.call(this);
    });
    const disposed = mounted.dispose();
    try {
      await stopping;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(order).toEqual(["runtime-stopping"]);
    } finally {
      release();
      await disposed;
    }
    expect(order).toEqual(["runtime-stopping", "runtime-drained", "storage-closed"]);
    expect(unregisterRpc).toHaveBeenCalledOnce();
    const reopened = await BindingStore.open(ctx.storageDomain, directory);
    await reopened.close();
  });

  it("creates a workspace session, executes a scoped Bash alias and exports the real tool result", async () => {
    const directory = await home();
    const { ctx, catalog, runtime, bridge } = await harness(directory, [toolCall(), answer("完成")]);
    const sessionId = await runtime.createSession(join(directory, "new workspace"));
    const agent = ctx.agents.get(SessionId(sessionId))!;
    expect(ctx.agentPresets.composedPreset(agent.ctx)).toBe("standard");
    expect(ctx.tools.schemas(scopeOf(agent.ctx)).map((tool) => tool.name)).toContain("Bash");
    expect(ctx.tools.schemas().map((tool) => tool.name)).not.toContain("Bash");
    const progress: TurnProgress[] = [];
    await expect(bridge.send(sessionId, inbound("执行工具"), (update) => progress.push(update))).resolves.toMatchObject({ text: "完成", reason: "completed" });
    await agent.whenIdle();
    expect(progress).toContainEqual(expect.objectContaining({ type: "tool-end", callId: "bash-call", name: "Bash", failed: false, result: "workspace output" }));
    expect(progress).toContainEqual(expect.objectContaining({ type: "text-delta", text: "完成" }));
    const history = await new HistoryExporter(ctx).export(sessionId);
    expect(history).toHaveLength(2);
    expect(history[1].item_list).toContainEqual({ type: 12, tool_call_result_item: { tool_call_id: "bash-call", summary: "workspace output" } });
    expect((await catalog.list()).map((session) => session.id)).toContain(sessionId);
    expect(catalog.listWorkspaces()[0].sessionIds).toContain(sessionId);
    await bridge.setAccess(sessionId, "danger-full-access");
    expect(ctx.permissionPresets.current(agent.session)).toBe("danger-full-access");
  });

  it("resumes a cold persisted session with its original preset after the host default changes", async () => {
    const directory = await home();
    const first = await harness(directory, [answer("首次回复")]);
    const sessionId = await first.runtime.createSession(join(directory, "workspace"));
    await first.bridge.send(sessionId, inbound("第一次"), () => {});
    await first.ctx.agents.get(SessionId(sessionId))!.whenIdle();
    await first.bridge.setAccess(sessionId, "danger-full-access");
    await first.ctx.sessions.flush(first.ctx.agents.get(SessionId(sessionId))!.session);
    await first.bridge.dispose();
    await first.runtime.dispose();
    await first.bindings.close();
    await first.ctx.fiber.dispose();

    const restarted = await harness(directory, [toolCall(), answer("恢复完成")], "minimal");
    expect(restarted.ctx.agents.get(SessionId(sessionId))).toBeUndefined();
    await expect(restarted.bridge.send(sessionId, inbound("继续"), () => {})).resolves.toMatchObject({ text: "恢复完成", reason: "completed" });
    const agent = restarted.ctx.agents.get(SessionId(sessionId))!;
    await agent.whenIdle();
    expect(restarted.ctx.agentPresets.composedPreset(agent.ctx)).toBe("standard");
    expect(restarted.ctx.permissionPresets.current(agent.session)).toBe("danger-full-access");
    const history = await new HistoryExporter(restarted.ctx).export(sessionId);
    expect(history).toHaveLength(4);
    expect(history[3].item_list).toContainEqual({ type: 12, tool_call_result_item: { tool_call_id: "bash-call", summary: "workspace output" } });
    await restarted.bridge.dispose();
    expect(restarted.ctx.agents.get(SessionId(sessionId))).toBeUndefined();
  });

  it("enables sessions created directly by DSH while preserving a manual disable", async () => {
    const directory = await home();
    const { ctx, catalog, bindings, runtime } = await harness(directory, []);
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    expect(runtime.status("from-dsh").enabled).toBe(false);
    await bindings.bind({ accountId: "fixture-account", userId: "user", boundAt: 1 });
    await runtime.reconcile();
    const first = await ctx.agents.create({ sessionId: SessionId("from-dsh"), meta: { cwd: directory } });
    disposers.push(() => first.dispose());
    await vi.waitFor(() => expect(sdk.client.enableSessionId).toHaveBeenCalledWith("from-dsh"));
    expect(runtime.status("from-dsh").enabled).toBe(true);
    await runtime.disableSessionId("from-dsh");
    const second = await ctx.agents.create({ sessionId: SessionId("another-dsh-session"), meta: { cwd: directory } });
    disposers.push(() => second.dispose());
    await vi.waitFor(() => expect(sdk.client.enableSessionId).toHaveBeenCalledWith("another-dsh-session"));
    const child = await ctx.agents.create({ sessionId: SessionId("child"), meta: { cwd: directory, origin: "subagent" } });
    disposers.push(() => child.dispose());
    expect(runtime.status("from-dsh").enabled).toBe(false);
    expect(runtime.status("child").enabled).toBe(false);
    expect(sdk.client.enableSessionId).toHaveBeenCalledTimes(2);
  });

  it("does not enable a disabled session when DSH resumes it from persistence", async () => {
    const directory = await home();
    const first = await harness(directory, [answer("saved reply")]);
    const localId = await first.runtime.createSession(join(directory, "workspace"));
    await first.bridge.send(localId, inbound("saved prompt"), () => {});
    await first.ctx.agents.get(SessionId(localId))!.whenIdle();
    await first.ctx.sessions.flush(first.ctx.agents.get(SessionId(localId))!.session);
    await first.bridge.dispose();
    await first.runtime.dispose();
    await first.bindings.close();
    await first.ctx.fiber.dispose();

    const restarted = await harness(directory, [answer("resumed reply")]);
    const sdk = channel();
    sdk.mappings.set(localId, { sessionId: "disabled-protocol-id", enabled: false });
    vi.spyOn(restarted.catalog, "listForHistorySync").mockResolvedValue([]);
    const binding = { accountId: "fixture-account", userId: "user", boundAt: 1 };
    await restarted.bindings.bind(binding);
    await restarted.bindings.saveHistorySync(binding, localId, { lastSyncTime: Date.now() - 1, pendingReplies: [] });
    await restarted.runtime.reconcile();
    expect(restarted.ctx.agents.get(SessionId(localId))).toBeUndefined();
    await restarted.bridge.send(localId, inbound("resume prompt"), () => {});
    await restarted.ctx.agents.get(SessionId(localId))!.whenIdle();
    expect(sdk.client.enableSessionId).not.toHaveBeenCalled();
    expect(restarted.runtime.status(localId).enabled).toBe(false);
    expect(sdk.mappings.get(localId)).toEqual({ sessionId: "disabled-protocol-id", enabled: false });
  });

  it("keeps mini-program-created sessions free for the SDK's caller-supplied protocol id", async () => {
    const directory = await home();
    const { catalog, bindings, runtime } = await harness(directory, []);
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    await bindings.bind({ accountId: "fixture-account", userId: "user", boundAt: 1 });
    await runtime.reconcile();
    const localId = await sdk.provider().createSession(join(directory, "mini-workspace"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(sdk.client.enableSessionId).not.toHaveBeenCalled();
    sdk.mappings.set(localId, { sessionId: "mini-supplied-protocol-id", enabled: true });
    expect(sdk.client.getSessionId(localId)).toBe("mini-supplied-protocol-id");
    expect(runtime.status(localId).enabled).toBe(true);
  });

  it("keeps the mini-program history provider full even when the automatic watermark is newer", async () => {
    const directory = await home();
    const { ctx, catalog, bindings, runtime, bridge } = await harness(directory, [answer("first reply"), answer("second reply")]);
    const localId = await runtime.createSession(join(directory, "workspace"));
    await bridge.send(localId, inbound("first prompt"), () => {});
    await ctx.agents.get(SessionId(localId))!.whenIdle();
    await bridge.send(localId, inbound("second prompt"), () => {});
    await ctx.agents.get(SessionId(localId))!.whenIdle();
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    const binding = { accountId: "fixture-account", userId: "user", boundAt: 1 };
    await bindings.bind(binding);
    await runtime.reconcile();
    await vi.waitFor(() => expect(runtime.accountStatus().historySync?.phase).toBe("idle"));
    await bindings.saveHistorySync(binding, localId, { lastSyncTime: Date.now() + 100_000, pendingReplies: [] });
    await runtime.enableSessionId(localId);
    const history = await sdk.provider().listHistoryMessages!(localId);
    expect(history).toHaveLength(4);
    expect(history.every((message) => message.create_time_ms < bindings.getHistorySync(localId)!.lastSyncTime)).toBe(true);
    expect(runtime.status(localId).historySync?.lastSyncTime).toBe(bindings.getHistorySync(localId)!.lastSyncTime);
    expect(runtime.accountStatus().historySync).not.toHaveProperty("lastSyncTime");
  });

  it("keeps native/live ids within their binding and gives a new bot fresh history ids", async () => {
    const directory = await home();
    const { ctx, catalog, bindings, runtime } = await harness(directory, [answer("native reply")]);
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    const binding = { accountId: "fixture-account", userId: "user", boundAt: 1 };
    await bindings.bind(binding);
    await runtime.reconcile();
    const localId = await runtime.createSession(join(directory, "workspace"));
    const sessionId = sdk.client.getSessionId(localId);
    const scope = messageClientIdScope(bindings.get()!, sessionId);
    sdk.emit({ ...inbound("native prompt"), from: "user", localSessionId: localId,
      sessionId, raw: { client_id: "native-user-id" } });
    await vi.waitFor(() => expect(sdk.persisted).toHaveBeenCalled());
    await ctx.agents.get(SessionId(localId))!.whenIdle();
    const originalProvider = sdk.provider();
    const original = await originalProvider.listHistoryMessages!(localId);
    expect(original).toHaveLength(2);
    expect(original[0].client_id).toBe("native-user-id");
    expect(original[1].client_id.startsWith(`dsh:${scope}:`)).toBe(true);
    expect(sdk.persisted.mock.calls[0][0].clientId).toBe(original[1].client_id);

    const nextBinding = { ...binding, accountId: "other-bot", boundAt: 2 };
    await bindings.bind(nextBinding);
    await runtime.reconcile();
    const nextScope = messageClientIdScope(bindings.get()!, sessionId);
    const migrated = await sdk.provider().listHistoryMessages!(localId);
    expect(migrated).toHaveLength(2);
    expect(migrated.every((message) => message.client_id.startsWith(`dsh:${nextScope}:`))).toBe(true);
    expect(migrated.every((message) => !original.some((old) => old.client_id === message.client_id))).toBe(true);
    expect(await originalProvider.listHistoryMessages!(localId)).toEqual(original);

    await bindings.bind({ ...nextBinding, boundAt: 3 });
    await runtime.reconcile();
    const rebound = await sdk.provider().listHistoryMessages!(localId);
    expect(rebound).toHaveLength(migrated.length);
    expect(rebound.every(message => !migrated.some(old => old.client_id === message.client_id))).toBe(true);
  });

  it("passes the bound owner to the SDK despite a stale account cache and updates it on rebinding", async () => {
    const directory = await home();
    const { catalog, bindings, runtime } = await harness(directory, []);
    const sdk = channel();
    configureStateDir(join(directory, "sdk"));
    saveHermitKitAccount("fixture-account", { token: "fixture-token", userId: "cached-user" });
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    await bindings.bind({ accountId: "fixture-account", userId: "bound-user", boundAt: 1 });
    await runtime.reconcile();
    expect(sdkFactory).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "bound-user" }));
    await bindings.bind({ accountId: "fixture-account", userId: "new-user", boundAt: 2 });
    await runtime.reconcile();
    expect(sdkFactory).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "new-user" }));
    expect(sdk.client.stop).toHaveBeenCalledOnce();
    expect(sdk.client.start).toHaveBeenCalledTimes(2);
  });

  it("passes the cached owner to the SDK when restoring a binding without a user id", async () => {
    const directory = await home();
    const { catalog, bindings, runtime } = await harness(directory, []);
    const sdk = channel();
    configureStateDir(join(directory, "sdk"));
    saveHermitKitAccount("fixture-account", { token: "fixture-token", userId: "cached-user" });
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    await bindings.bind({ accountId: "fixture-account", userId: "", boundAt: 1 });
    await runtime.reconcile();
    expect(sdkFactory).toHaveBeenLastCalledWith(expect.objectContaining({ userId: "cached-user" }));
    expect(sdk.client.start).toHaveBeenCalledOnce();
    expect(runtime.accountStatus().phase).toBe("online");
  });

  it("restarts the account runtime for a fresh binding to the same account", async () => {
    const directory = await home();
    const { catalog, bindings, runtime } = await harness(directory, []);
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    await bindings.bind({ accountId: "fixture-account", userId: "user", boundAt: 1 });
    await runtime.reconcile();
    await bindings.bind({ accountId: "fixture-account", userId: "user", boundAt: 2 });
    await runtime.reconcile();
    expect(sdkFactory).toHaveBeenCalledTimes(2);
    expect(sdk.client.start).toHaveBeenCalledTimes(2);
    expect(sdk.client.stop).toHaveBeenCalledOnce();
    expect(sdkFactory.mock.calls.at(-1)![0]).not.toHaveProperty("allowFrom");
  });

  it("replies to the actual group sender and rejects stale deliveries after a rebind", async () => {
    const directory = await home();
    const { catalog, bindings, runtime, model } = await harness(directory, [answer("group reply")]);
    const sdk = channel();
    vi.spyOn(catalog, "listForHistorySync").mockResolvedValue([]);
    await bindings.bind({ accountId: "fixture-account", userId: "user", boundAt: 1 });
    await runtime.reconcile();
    const id = await runtime.createSession(join(directory, "workspace"));
    const message = { ...inbound("group prompt"), from: "other-user", groupId: "00042", contextToken: "group-token",
      localSessionId: id, sessionId: sdk.client.getSessionId(id) };
    expect(sdkFactory.mock.calls.at(-1)![0]).not.toHaveProperty("allowFrom");
    sdk.emit(message);
    await vi.waitFor(() => expect(sdk.client.completeTurn).toHaveBeenCalledTimes(1));
    expect(model.requests).toHaveLength(1);
    expect(sdk.client.createStream).toHaveBeenCalledWith("other-user", expect.objectContaining({
      groupId: "00042", contextToken: "group-token", sessionId: message.sessionId,
    }));
    await bindings.bind({ accountId: "fixture-account", userId: "new-owner", boundAt: 2 });
    sdk.emit(message);
    await new Promise(resolve => setImmediate(resolve));
    expect(model.requests).toHaveLength(1);
  });
});
