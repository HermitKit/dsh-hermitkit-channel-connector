import type { Context } from "@deepseek-ai/cordis";
import z from "@deepseek-ai/schemastery";
import type {} from "@deepseek-ai/dsh-agent-default-model";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-attachment";
import type {} from "@deepseek-ai/dsh-api-session-controller";
import type {} from "@deepseek-ai/dsh-app-boot";
import type {} from "@deepseek-ai/dsh-client-connection";
import type {} from "@deepseek-ai/dsh-host-webserver";
import type {} from "@deepseek-ai/dsh-permission-presets";
import type {} from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-projection";
import type {} from "@deepseek-ai/dsh-session-query";
import type {} from "@deepseek-ai/dsh-storage-domain";
import type {} from "@deepseek-ai/dsh-user-approval";
import type {} from "@deepseek-ai/dsh-workspace";
import { DEFAULT_APP_BASE_URL, DEFAULT_BASE_URL, logger } from "@hermitkit/hermitkit-channel-sdk";
import { BindingStore, hermitKitBindingSpec } from "./binding-store.js";
import { LoginManager } from "./login-manager.js";
import { RuntimeManager } from "./runtime-manager.js";
import { SessionCatalog } from "./session-catalog.js";
import { installHermitKitRpc } from "./hermitkit-rpc.js";

export const name = "@hermitkit/dsh-hermitkit-channel-connector";
export const inject = [
  "agentDefaultModel",
  "agentPresets",
  "agents",
  "attachments",
  "connection",
  "approval",
  "llm",
  "permissionPresets",
  "profileContext",
  "sessionController",
  "sessionProjections",
  "sessionQuery",
  "sessions",
  "storageDomain",
  "webServer",
  "workspaceRegistry",
];

export interface Config {
  readonly baseUrl: string;
  readonly appBaseUrl: string;
  readonly turnTimeoutMs: number;
  readonly loginTimeoutMs: number;
  readonly stateDir: string;
  readonly botAgent: string;
  readonly showDebug: boolean;
}

export const Config: z<Config> = z.object({
  baseUrl: z.string().min(1).max(2_048).default(DEFAULT_BASE_URL),
  appBaseUrl: z.string().min(1).max(2_048).default(DEFAULT_APP_BASE_URL),
  turnTimeoutMs: z.number().step(1).min(1).default(600_000),
  loginTimeoutMs: z.number().step(1).min(1_000).default(480_000),
  stateDir: z.string().default(""),
  botAgent: z.string().min(1).max(256).default("DSHHermitKit/0.3.10"),
  showDebug: z.boolean().default(false),
});

/** Install the Host runtime, binding persistence, and trusted Settings RPC. */
export async function apply(ctx: Context, config: Config): Promise<void> {
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const appBaseUrl = normalizeBaseUrl(config.appBaseUrl, "appBaseUrl");
  const stateDir = config.stateDir.trim() || undefined;
  const bindings = await BindingStore.open(ctx.storageDomain, ctx.profileContext.home);
  let disposeRuntime: (() => Promise<void>) | undefined;
  // Cordis disposes separate effects concurrently. Keep storage alive until
  // login and channel work have drained, including activation rollback.
  ctx.effect(() => async () => {
    try {
      await disposeRuntime?.();
    } finally {
      await bindings.close();
    }
  }, "channel connector runtime and storage");
  const catalog = new SessionCatalog(ctx);
  const runtime = new RuntimeManager(ctx, bindings, catalog, {
    baseUrl,
    appBaseUrl,
    stateDir,
    botAgent: config.botAgent,
    turnTimeoutMs: config.turnTimeoutMs,
  }, (error) => logger.warn(`[${name}] channel runtime error: ${String(error)}`));
  const login = new LoginManager(
    bindings,
    { baseUrl, appBaseUrl, stateDir, botAgent: config.botAgent, loginTimeoutMs: config.loginTimeoutMs },
    () => runtime.reconcile(),
    () => runtime.accountStatus(),
    (error) => logger.warn(`[${name}] channel login error: ${String(error)}`),
  );

  ctx.on("webserver/index-inject", (table) => {
    table.push({ kind: "global", name: "__DSH_HERMITKIT_DEBUG__", value: config.showDebug });
  });

  const stopWatch = ctx.on("domain/changed", (change) => {
    if (change.domain !== hermitKitBindingSpec.name || change.table !== "") return;
    void runtime.reconcile().catch((error: unknown) => logger.warn(`[${name}] channel runtime reconcile error: ${String(error)}`));
  });
  const disposeRpc = installHermitKitRpc(ctx, catalog, login, runtime, config.showDebug);

  disposeRuntime = async () => {
    stopWatch();
    await disposeRpc();
    await login.dispose();
    await runtime.dispose();
  };
  await runtime.reconcile();
}

function normalizeBaseUrl(value: string, field = "baseUrl"): string {
  const parsed = new URL(value.trim());
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`频道 ${field} 必须使用 http 或 https 协议。`);
  }
  return parsed.toString().replace(/\/$/u, "");
}

export { BindingStore, HERMITKIT_SETTINGS_NAMESPACE, HermitKitSettingsSchema } from "./binding-store.js";
export { CorrelatedTurnCollector, DshAdapter } from "./dsh-adapter.js";
export { LoginManager } from "./login-manager.js";
export { OutboundTurn } from "./outbound-stream.js";
export { RuntimeManager } from "./runtime-manager.js";
export { SessionCatalog, readableWorkspace } from "./session-catalog.js";
export type { CatalogSession, CatalogWorkspace } from "./session-catalog.js";
export type * from "./types.js";
