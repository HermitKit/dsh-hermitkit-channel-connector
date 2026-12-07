import { createHash } from "node:crypto";
import type { HermitKitBinding } from "./types.js";

/** Stable on restart; a successful new binding starts a new message namespace. */
export function messageClientIdScope(
  binding: Pick<HermitKitBinding, "userId" | "accountId" | "clientIdGeneration">,
  protocolSessionId: string,
): string {
  const identity = [binding.userId.trim(), binding.accountId.trim(), protocolSessionId.trim()];
  if (identity.some((part) => !part)) throw new Error("生成消息 client_id 缺少绑定用户、bot 或协议会话。");
  const generation = binding.clientIdGeneration;
  if (generation !== undefined && (!Number.isSafeInteger(generation) || generation < 0)) throw new Error("消息绑定时间无效。");
  return createHash("sha256").update(JSON.stringify(generation === undefined ? identity : [...identity, generation])).digest("hex").slice(0, 32);
}

/** Shared by live forwarding and history export, including deferred replies. */
export function dshClientId(messageId: string, scope?: string): string {
  return scope === undefined ? `dsh:${messageId}` : `dsh:${scope}:${messageId}`;
}
