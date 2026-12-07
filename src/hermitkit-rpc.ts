import type { Context } from "@deepseek-ai/cordis";
import { clientRequestSchema } from "@deepseek-ai/dsh-client-connection";
import { LogoutNotificationError, type LoginManager } from "./login-manager.js";
import type { RuntimeManager } from "./runtime-manager.js";
import type { SessionCatalog } from "./session-catalog.js";
import type { HermitKitConnectorSnapshot, HermitKitSessionStatus } from "./types.js";

export const HERMITKIT_RPC_CHANNEL = "/api";

type RpcResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: "internal"; readonly message: string; readonly details: Record<string, unknown> } };

/** Register the trusted browser operations used by the Settings card. */
export function installHermitKitRpc(
  ctx: Context,
  catalog: SessionCatalog,
  login: LoginManager,
  runtime: RuntimeManager,
  showDebug = false,
): () => Promise<void> {
  const dispatch = async (endpoint: string, payload: unknown, signal: AbortSignal): Promise<RpcResult<unknown>> => {
    if (!showDebug && endpoint.startsWith("debug_")) return failure("调试功能未启用。");
    try {
      switch (endpoint) {
        case "sessions":
          assertEmpty(payload);
          return success(await snapshot(catalog, login, runtime, signal));
        case "create_session":
          assertEmpty(payload);
          return success(await runtime.createSession());
        case "status":
          assertEmpty(payload);
          return success(login.status());
        case "begin":
          assertEmpty(payload);
          return success(await login.begin());
        case "verify":
          return success(login.submitVerifyCode(readCode(payload)));
        case "unbind":
          assertEmpty(payload);
          return success(await login.unbind());
        case "force_unbind":
          assertEmpty(payload);
          return success(await login.unbind({ force: true }));
        case "enable":
          return success(await runtime.enableSessionId(readSessionId(payload)));
        case "disable":
          return success(await runtime.disableSessionId(readSessionId(payload)));
        case "debug_control": {
          const request = readDebugControl(payload);
          return success(await runtime.debugControlCommand(request.from, request.text, request.contextToken));
        }
        case "debug_message": {
          const request = readDebugMessage(payload);
          return success(await runtime.debugMessage(request.from, request.sessionId, request.text, request.contextToken));
        }
        case "debug_message_start": {
          const request = readDebugMessage(payload);
          return success(runtime.startDebugMessage(request.from, request.sessionId, request.text, request.contextToken));
        }
        case "debug_message_poll": {
          const request = readDebugMessagePoll(payload);
          return success(runtime.pollDebugMessage(request.debugId, request.cursor));
        }
        case "debug_sync_history": {
          const request = readDebugSyncHistory(payload);
          return success(await runtime.debugSyncHistory(request.sessionId, request.dryRun));
        }
        case "session_status": {
          const sessionId = readSessionId(payload);
          return success(runtime.status(sessionId));
        }
        default:
          return failure("未知的频道操作。");
      }
    } catch (error) {
      return failure(error instanceof Error ? error.message : "频道操作失败。",
        error instanceof LogoutNotificationError ? { reason: "logout_notification_failed" } : {});
    }
  };
  return ctx.connection.fetch.register({
    path: `${HERMITKIT_RPC_CHANNEL}/hermitkit`,
    methods: ["POST"],
    requestBody: "buffered",
    async fetch(request) {
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return new Response("请求必须是 JSON。", { status: 400 });
      }
      const envelope = clientRequestSchema.safeParse(body);
      if (!envelope.success) return new Response("无效的 RPC 请求。", { status: 400 });
      const { rpcId, method, payload } = envelope.data;
      const result = method !== "hermitkit" || !isRecord(payload) || typeof payload.endpoint !== "string"
        ? failure("无效的频道操作。")
        : await dispatch(payload.endpoint, payload.payload, request.signal);
      return Response.json({ type: "server-response", rpcId, result });
    },
  });
}

async function snapshot(
  catalog: SessionCatalog,
  login: LoginManager,
  runtime: RuntimeManager,
  signal: AbortSignal,
): Promise<HermitKitConnectorSnapshot> {
  const sessions = await catalog.list(signal);
  const account = login.status();
  return {
    account,
    sessions: sessions.map((session) => ({ ...session, status: runtime.status(session.id, account) })),
  };
}

function success<T>(value: T): RpcResult<T> {
  return { ok: true, value };
}

function failure(message: string, details: Record<string, unknown> = {}): RpcResult<never> {
  return { ok: false, error: { code: "internal", message, details } };
}

function readSessionId(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length !== 1 || typeof value.sessionId !== "string") {
    throw new Error("请求缺少有效的 sessionId。");
  }
  const sessionId = value.sessionId.trim();
  if (sessionId === "" || sessionId.length > 256) throw new Error("请求中的 sessionId 无效。");
  return sessionId;
}

function readDebugSyncHistory(value: unknown): { sessionId: string; dryRun: boolean } {
  if (!isRecord(value) || typeof value.sessionId !== "string") throw new Error("历史同步请求格式无效。");
  if (Object.keys(value).some((key) => key !== "sessionId" && key !== "dryRun")) throw new Error("历史同步请求格式无效。");
  if (value.dryRun !== undefined && typeof value.dryRun !== "boolean") throw new Error("历史同步的 dryRun 无效。");
  return { sessionId: readSessionId({ sessionId: value.sessionId }), dryRun: value.dryRun === true };
}

function readCode(value: unknown): string {
  if (!isRecord(value) || Object.keys(value).length !== 1 || typeof value.code !== "string") {
    throw new Error("验证码请求格式无效。");
  }
  const code = value.code.trim();
  if (!/^\d{1,16}$/u.test(code)) throw new Error("验证码无效。");
  return code;
}

function readDebugControl(value: unknown): { from: string; text: string; contextToken?: string } {
  if (!isRecord(value) || typeof value.from !== "string" || typeof value.text !== "string") {
    throw new Error("调试控制命令请求格式无效。");
  }
  if (Object.keys(value).some((key) => key !== "from" && key !== "text" && key !== "contextToken")) {
    throw new Error("调试控制命令请求格式无效。");
  }
  const from = value.from.trim();
  const text = value.text.trim();
  if (!from || !text || text.length > 64 * 1024) {
    throw new Error("调试控制命令的发送方和内容不能为空，且内容不能超过 64 KiB。");
  }
  if (value.contextToken !== undefined && typeof value.contextToken !== "string") {
    throw new Error("调试控制命令的 contextToken 无效。");
  }
  const contextToken = typeof value.contextToken === "string" ? value.contextToken.trim() : undefined;
  return { from, text, ...(contextToken ? { contextToken } : {}) };
}

function readDebugMessage(value: unknown): { from: string; sessionId: string; text: string; contextToken?: string } {
  if (!isRecord(value) || typeof value.from !== "string" || typeof value.sessionId !== "string" || typeof value.text !== "string") {
    throw new Error("调试普通消息请求格式无效。");
  }
  if (Object.keys(value).some((key) => !["from", "sessionId", "text", "contextToken"].includes(key))) {
    throw new Error("调试普通消息请求格式无效。");
  }
  const from = value.from.trim();
  const sessionId = value.sessionId.trim();
  const text = value.text.trim();
  if (!from || !sessionId || !text || text.length > 64 * 1024) {
    throw new Error("调试普通消息的发送方、session_id 和内容不能为空，且内容不能超过 64 KiB。");
  }
  if (value.contextToken !== undefined && typeof value.contextToken !== "string") {
    throw new Error("调试普通消息的 contextToken 无效。");
  }
  const contextToken = typeof value.contextToken === "string" ? value.contextToken.trim() : undefined;
  return { from, sessionId, text, ...(contextToken ? { contextToken } : {}) };
}

function readDebugMessagePoll(value: unknown): { debugId: string; cursor: number } {
  if (!isRecord(value) || typeof value.debugId !== "string" || typeof value.cursor !== "number") {
    throw new Error("调试消息轮询请求格式无效。");
  }
  if (Object.keys(value).some((key) => key !== "debugId" && key !== "cursor")) {
    throw new Error("调试消息轮询请求格式无效。");
  }
  const debugId = value.debugId.trim();
  if (!debugId || debugId.length > 256 || !Number.isSafeInteger(value.cursor) || value.cursor < 0) {
    throw new Error("调试消息轮询参数无效。");
  }
  return { debugId, cursor: value.cursor };
}

function assertEmpty(value: unknown): void {
  if (!isRecord(value) || Object.keys(value).length !== 0) throw new Error("请求格式无效。");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type { HermitKitSessionStatus };
