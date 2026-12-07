import type { Context } from "@deepseek-ai/cordis";
import type { ToolResultMessage } from "@deepseek-ai/dsh-llm";
import { SessionId, type SessionEvent } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-query";
import { MessageItemType, MessageType, type ImportHistoryMessage, type MessageItem } from "@hermitkit/hermitkit-channel-sdk";
import type { InboundClientIdStore } from "./inbound-client-id-store.js";
import { dshClientId } from "./message-client-id.js";

/** Keep each uploaded tool result bounded, matching the live stream rendering. */
const TOOL_RESULT_MAX_CHARS = 8_000;

interface ContentBlockLike {
  readonly type: string;
  readonly text?: string;
  readonly id?: unknown;
  readonly name?: string;
  readonly arguments?: string;
}

interface MessageLike {
  readonly id: unknown;
  readonly content: readonly ContentBlockLike[];
  readonly source?: { readonly kind?: string };
}

/** One turn's bot reply collected across its steps before it becomes an upload message. */
interface BotReply {
  /** Turn that owns the reply; assistant output from another turn starts a new reply. */
  readonly turn: number | undefined;
  readonly firstMessageId: string;
  readonly createTimeMs: number;
  readonly items: MessageItem[];
  readonly toolNames: Map<string, string>;
}

export interface HistorySnapshot {
  readonly messages: ImportHistoryMessage[];
  /** Stable client ids held back while the latest turn is still running. */
  readonly pendingClientIds: readonly string[];
  readonly updateTime: number;
}

/**
 * Converts a DSH session log into HermitKit history messages.
 *
 * Each direct user prompt becomes one user message. Everything the agent
 * produced in the same turn (reasoning, visible text, tool calls and results)
 * is folded into one bot message, mirroring how the live channel renders a
 * turn. The turn is taken from each event's own `turn` field, so a log that
 * is missing a turn boundary still never folds two turns into one message.
 * Synthetic user-role context is never uploaded as a user message; tool-role
 * messages are folded into the bot reply.
 *
 * client_id is stable across exports: a user message forwarded from the
 * channel reuses the client_id it arrived with (recorded at forwarding time);
 * any other message uses `dsh:{binding scope}:{DSH message id}`. A bot reply
 * uses the id of its first assistant message, which is also the client_id of the
 * first item the live channel stored for that reply.
 * Because a stored client_id is never rewritten, the bot reply of a turn that
 * is still running (the latest turn, without `turn/end`) is held back; it is
 * exported in full by a later sync once the turn has ended.
 * Every message in the log is exported, including those that also reached DSH
 * through the live channel.
 */
export class HistoryExporter {
  constructor(
    private readonly ctx: Context,
    private readonly inboundClientIds?: InboundClientIdStore,
    private readonly scopeForSession?: (localSessionId: string) => string,
  ) {}

  async export(localSessionId: string): Promise<ImportHistoryMessage[]> {
    return (await this.snapshot(localSessionId)).messages;
  }

  async snapshot(localSessionId: string): Promise<HistorySnapshot> {
    const scope = this.scopeForSession?.(localSessionId);
    const snapshot = await this.ctx.sessionQuery.readSession(SessionId(localSessionId));
    const clientIds = scope === undefined ? undefined : await this.inboundClientIds?.lookup(scope, localSessionId);
    return convertHistorySnapshot(snapshot.events, clientIds, scope);
  }
}

/** Pure conversion from raw session events; exported for tests. */
export function convertSessionEvents(
  events: readonly SessionEvent[],
  inboundClientIds?: ReadonlyMap<string, string>,
  scope?: string,
): ImportHistoryMessage[] {
  return convertHistorySnapshot(events, inboundClientIds, scope).messages;
}

export function convertHistorySnapshot(
  events: readonly SessionEvent[],
  inboundClientIds?: ReadonlyMap<string, string>,
  scope?: string,
): HistorySnapshot {
  const output: ImportHistoryMessage[] = [];
  const pendingClientIds: string[] = [];
  const openTurn = findOpenTurn(events);
  let reply: BotReply | undefined;

  const flushReply = (): void => {
    if (reply !== undefined && reply.items.length > 0) {
      const message = {
        client_id: dshClientId(reply.firstMessageId, scope),
        message_type: MessageType.BOT,
        create_time_ms: reply.createTimeMs,
        item_list: reply.items,
      };
      if (openTurn !== undefined && reply.turn === openTurn) pendingClientIds.push(message.client_id);
      else output.push(message);
    }
    reply = undefined;
  };

  for (const event of events) {
    switch (event.type) {
      case "turn/start":
      case "turn/end":
        flushReply();
        break;
      case "user/message": {
        const message = event.data as unknown as MessageLike;
        if (message.source?.kind !== "user") break;
        flushReply();
        const items = userItems(message.content);
        if (items.length === 0) break;
        output.push({
          client_id: inboundClientIds?.get(String(message.id)) ?? dshClientId(String(message.id), scope),
          message_type: MessageType.USER,
          create_time_ms: event.time,
          item_list: items,
        });
        break;
      }
      case "assistant/message": {
        const data = event.data as unknown as { readonly turn?: number; readonly message: MessageLike };
        const turn = eventTurn(data);
        if (reply !== undefined && reply.turn !== turn) flushReply();
        const message = data.message;
        reply ??= {
          turn,
          firstMessageId: String(message.id),
          createTimeMs: event.time,
          items: [],
          toolNames: new Map(),
        };
        appendAssistantItems(reply, message.content);
        break;
      }
      case "tool/result": {
        const data = event.data;
        // A result only belongs to the reply of its own turn.
        if (reply === undefined || reply.turn !== eventTurn(data)) break;
        appendToolResult(reply, data.message, data.error);
        break;
      }
      default:
        break;
    }
  }
  flushReply();
  return {
    messages: output,
    pendingClientIds,
    updateTime: events.reduce((latest, event) => Math.max(latest, event.time), 0),
  };
}

/**
 * Returns the latest turn when it has no `turn/end` yet. Earlier turns missing
 * their `turn/end` are treated as finished, since a newer turn has started.
 */
function findOpenTurn(events: readonly SessionEvent[]): number | undefined {
  let latest: number | undefined;
  const ended = new Set<number>();
  for (const event of events) {
    const turn = eventTurn((event.data ?? {}) as { readonly turn?: unknown });
    if (turn === undefined) continue;
    if (latest === undefined || turn > latest) latest = turn;
    if (event.type === "turn/end") ended.add(turn);
  }
  return latest !== undefined && !ended.has(latest) ? latest : undefined;
}

function eventTurn(data: { readonly turn?: unknown }): number | undefined {
  return typeof data.turn === "number" ? data.turn : undefined;
}

function userItems(content: readonly ContentBlockLike[]): MessageItem[] {
  const text = content
    .map((block) => {
      if (block.type === "text") return block.text ?? "";
      if (block.type === "image") return "[图片]";
      if (block.type === "file") return "[文件]";
      return "";
    })
    .filter((part) => part !== "")
    .join("\n");
  return text.trim() === "" ? [] : [{ type: MessageItemType.TEXT, text_item: { text } }];
}

function appendAssistantItems(reply: BotReply, content: readonly ContentBlockLike[]): void {
  for (const block of content) {
    if (block.type === "reasoning" && block.text?.trim()) {
      reply.items.push({ type: MessageItemType.THINKING, thinking_item: { text: block.text } });
    } else if (block.type === "text" && block.text?.trim()) {
      reply.items.push({ type: MessageItemType.TEXT, text_item: { text: block.text } });
    } else if (block.type === "tool-call") {
      const toolCallId = String(block.id);
      const toolName = block.name ?? "tool";
      reply.toolNames.set(toolCallId, toolName);
      reply.items.push({
        type: MessageItemType.TOOL_CALL_START,
        tool_call_start_item: { tool_name: toolName, tool_call_id: toolCallId, args_json: block.arguments ?? "" },
      });
    }
  }
}

function appendToolResult(
  reply: BotReply,
  message: ToolResultMessage,
  error: { readonly name: string; readonly code: string } | undefined,
): void {
  const toolCallId = String(message.toolCallId);
  const parts = message.content.map(renderToolContent).filter((part) => part !== "");
  if (parts.length === 0 && error !== undefined) parts.push(`${error.name} (${error.code})`);
  const toolName = reply.toolNames.get(toolCallId) ?? "tool";
  let summary = parts.join("\n") || (message.isError === true ? `${toolName} 执行失败` : `${toolName} 执行完成`);
  if (summary.length > TOOL_RESULT_MAX_CHARS) summary = `${summary.slice(0, TOOL_RESULT_MAX_CHARS)}\n…(truncated)…`;
  reply.items.push({
    type: MessageItemType.TOOL_CALL_RESULT,
    tool_call_result_item: { tool_call_id: toolCallId, summary },
  });
}

function renderToolContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const record = value as { readonly type?: unknown; readonly text?: unknown };
    if ((record.type === "text" || record.type === "reasoning") && typeof record.text === "string") return record.text;
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
