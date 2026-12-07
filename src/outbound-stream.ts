import { randomUUID } from "node:crypto";
import { MessageItemType, type MessageItem, type HermitKitClient, type HermitKitCompleteTurnOptions } from "@hermitkit/hermitkit-channel-sdk";
import type { AssistantBlock, TurnProgress, TurnResult } from "./dsh-adapter.js";
import { dshClientId } from "./message-client-id.js";

export interface OutboundStreamOptions {
  readonly contextToken?: string;
  readonly sessionId?: string;
  /** `manual`: the stream never writes KV itself; items arrive via `persistItem`. */
  readonly persist?: "auto" | "manual";
  /** Delegate text batching and transport queuing to the SDK. */
  readonly buffered?: NonNullable<Parameters<HermitKitClient["createStream"]>[1]>["buffered"];
}

export interface OutboundTextOptions {
  readonly contextToken?: string;
  readonly sessionId?: string;
  readonly clientId?: string;
  readonly rootId?: bigint | string;
}

export interface OutboundStream {
  /** Server-assigned root available after stream creation; absent for debug streams. */
  readonly rootId?: bigint;
  sendThinking(text: string, options?: { readonly end?: boolean }): Promise<void>;
  sendResult(text: string, options?: { readonly end?: boolean }): Promise<{ messageId: string }>;
  sendToolCallStart(params: { toolName: string; toolCallId: string; args?: unknown }): Promise<void>;
  sendToolCallResult(params: { toolCallId: string; result?: unknown }): Promise<void>;
  persistItem(params: { clientId: string; item: MessageItem }): Promise<unknown>;
  end(): Promise<void>;
  abort(reason?: string): Promise<void>;
}

export interface OutboundClient {
  createStream(to: string, options?: OutboundStreamOptions): Promise<OutboundStream>;
  sendText(to: string, text: string, options?: OutboundTextOptions): Promise<{ messageId: string }>;
  sendItem?(to: string, item: MessageItem, options: OutboundTextOptions): Promise<unknown>;
  completeTurn(to: string, options: HermitKitCompleteTurnOptions): void;
}

const ASK_USER_QUESTION_TOOL = "ask_user_question";
const ASK_USER_QUESTION_RESULT = "频道连接器不支持 ask_user_question 的交互式提问，已取消当前会话轮次。";
/** Keep persisted tool results bounded, matching the history exporter. */
const TOOL_RESULT_MAX_CHARS = 8_000;

/** Serializes one DSH turn into thinking, result, and tool stream nodes. */
export class OutboundTurn {
  private tail = Promise.resolve();
  private streamPromise?: Promise<OutboundStream>;
  private rootId?: bigint;
  private streamFailed = false;
  private finalResultPersisted = false;
  private fallbackTask?: Promise<void>;
  private thinkingStep?: number;
  private thinkingSnapshot = "";
  private resultStep?: number;
  private resultSnapshot = "";
  private readonly toolCalls = new Map<string, { readonly name: string; readonly args: unknown }>();
  private readonly autoCompletedToolCalls = new Set<string>();
  /**
   * Bot-reply segment state, mirroring the history exporter: a segment starts
   * at the turn start and after each direct user prompt spliced into the turn.
   * Its first assistant message id is the client_id history upload uses, so the
   * first persisted item must carry the same scoped id as the uploaded segment.
   */
  private segmentFirstId?: string;
  private segmentFirstIdUsed = false;
  /** Text streamed in the current step before its assistant/message arrives. */
  private stepThinking = "";
  private stepResult = "";
  private stepPersisted = false;
  private readonly stepToolStarts = new Map<string, { readonly name: string; readonly args: unknown }>();
  private readonly nativeItems = new Map<string, MessageItem>();
  private readonly assignedIds = new Map<string, string>();
  private readonly persistedIds = new Set<string>();

  constructor(
    private readonly client: OutboundClient,
    private readonly to: string,
    private readonly contextToken: string | undefined,
    private readonly sessionId: string,
    private readonly onError: (error: unknown) => void,
    private readonly cancelSession?: () => void,
    private readonly clientIdScope?: string,
    private readonly isCurrent = () => true,
  ) {}

  /** Queue progress without allowing concurrent SDK stream mutation. */
  push(progress: TurnProgress): void {
    if (!this.isCurrent()) return;
    this.enqueue(() => this.deliver(progress));
  }

  /** Drain stream work and recover unsaved items under the original stream root. */
  async complete(result: TurnResult): Promise<void> {
    await this.tail;
    if (!this.isCurrent()) return;
    if (!this.streamFailed) {
      try {
        await this.finishOpenNodes();
        if (this.streamPromise !== undefined) {
          const stream = await this.streamPromise;
          if (!this.finalResultPersisted && result.text.trim() !== "") {
            await stream.sendResult(result.text, { end: true });
            this.finalResultPersisted = true;
          }
          await stream.end();
        } else if (result.text.trim() !== "") {
          await this.sendFallback(result.text);
        }
      } catch (error) {
        await this.breakStream(error);
      }
    }
    if (this.streamFailed && this.nativeItems.size > 0) {
      for (const [clientId, item] of this.nativeItems) {
        if (!this.isCurrent()) return;
        if (this.persistedIds.has(clientId)) continue;
        const options = { contextToken: this.contextToken, sessionId: this.sessionId, clientId,
          ...(this.rootId !== undefined ? { rootId: this.rootId } : {}) };
        if (this.client.sendItem) await this.client.sendItem(this.to, item, options);
        else if (item.type === MessageItemType.TEXT && item.text_item?.text) await this.client.sendText(this.to, item.text_item.text, options);
        else continue;
        this.persistedIds.add(clientId);
      }
    } else if (this.streamFailed && !this.finalResultPersisted) await this.sendFallback(result.text || "DSH 未能生成回复。");
  }

  /** Abort owned stream state and send one readable failure. */
  async fail(error: unknown): Promise<void> {
    await this.tail;
    await this.breakStream(error);
    await this.sendFallback("DSH 处理消息时发生错误，请稍后重试。");
  }

  private async deliver(progress: TurnProgress): Promise<void> {
    this.captureNativeItems(progress);
    if (this.streamFailed) return;
    switch (progress.type) {
      case "turn-start":
        this.resetSegment();
        return;
      case "user-interject":
        await this.persistUnmatchedStep();
        this.resetSegment();
        return;
      case "reasoning-delta":
        this.stepThinking += progress.text;
        await this.appendThinking(progress.step, progress.text);
        return;
      case "reasoning-end":
        if (this.thinkingStep === progress.step) await this.closeThinking();
        return;
      case "text-delta":
        this.stepResult += progress.text;
        await this.closeThinking();
        await this.appendResult(progress.step, progress.text);
        return;
      case "assistant-message":
        await this.closeThinking();
        await this.finishResult(progress.step, progress.text);
        await this.persistAssistantMessage(progress.messageId, progress.blocks);
        return;
      case "tool-start": {
        await this.closeThinking();
        await this.closeResult();
        const stream = await this.stream();
        this.toolCalls.set(progress.callId, { name: progress.name, args: progress.args });
        this.stepToolStarts.set(progress.callId, { name: progress.name, args: progress.args });
        await stream.sendToolCallStart({
          toolName: progress.name,
          toolCallId: progress.callId,
          args: progress.args,
        });
        if (progress.name === ASK_USER_QUESTION_TOOL) {
          const result = formatToolResult(progress.name, progress.args, ASK_USER_QUESTION_RESULT);
          await stream.sendToolCallResult({
            toolCallId: progress.callId,
            result,
          });
          // No DSH tool/result message exists for this synthetic answer.
          await this.persist(`${randomUUID()}`, toolResultItem(progress.callId, result), { random: true });
          this.toolCalls.delete(progress.callId);
          this.autoCompletedToolCalls.add(progress.callId);
          this.cancelSession?.();
        }
        return;
      }
      case "tool-end": {
        if (this.autoCompletedToolCalls.delete(progress.callId)) return;
        const stream = await this.stream();
        const invocation = this.toolCalls.get(progress.callId);
        this.toolCalls.delete(progress.callId);
        const result = progress.result || (progress.failed ? `${progress.name} 执行失败` : `${progress.name} 执行完成`);
        const formatted = formatToolResult(progress.name, invocation?.args, result);
        await stream.sendToolCallResult({
          toolCallId: progress.callId,
          result: formatted,
        });
        // Stored like the history exporter: the raw result, not the display framing.
        await this.persist(dshClientId(progress.messageId, this.clientIdScope), toolResultItem(progress.callId, result));
        return;
      }
      case "step-end":
        if (this.thinkingStep === progress.step) await this.closeThinking();
        if (this.resultStep === progress.step) await this.closeResult();
        await this.persistUnmatchedStep();
        return;
      case "turn-end":
        await this.finishOpenNodes();
        await this.persistUnmatchedStep();
        return;
    }
  }

  /** Keep durable IDs even when an earlier network write has already failed. */
  private captureNativeItems(progress: TurnProgress): void {
    if (progress.type === "turn-start" || progress.type === "user-interject") this.resetSegment();
    if (progress.type === "assistant-message") {
      this.segmentFirstId ??= progress.messageId;
      progress.blocks.forEach((block, index) => {
        const ownId = dshClientId(progress.messageId, this.clientIdScope) + (index ? `:${index}` : "");
        this.captureItem(ownId, assistantItem(block));
      });
    } else if (progress.type === "tool-end") {
      this.captureItem(dshClientId(progress.messageId, this.clientIdScope),
        toolResultItem(progress.callId, progress.result || (progress.failed ? `${progress.name} 执行失败` : `${progress.name} 执行完成`)));
    }
  }

  private captureItem(ownId: string, item: MessageItem): void {
    if (this.assignedIds.has(ownId)) return;
    const clientId = this.assignClientId(ownId, false);
    this.assignedIds.set(ownId, clientId);
    this.nativeItems.set(clientId, item);
  }

  private resetSegment(): void {
    this.segmentFirstId = undefined;
    this.segmentFirstIdUsed = false;
  }

  private resetStep(): void {
    this.stepThinking = "";
    this.stepResult = "";
    this.stepPersisted = false;
    this.stepToolStarts.clear();
  }

  /**
   * Persist one step from its durable assistant message, in the same order the
   * history exporter emits items. The first item of the segment takes
   * `dsh:{scope}:{segmentFirstId}`; later items take scoped per-item ids so the
   * server's (from_user_id, client_id) index never collides.
   */
  private async persistAssistantMessage(messageId: string, blocks: readonly AssistantBlock[]): Promise<void> {
    this.segmentFirstId ??= messageId;
    let index = 0;
    for (const block of blocks) {
      const item = assistantItem(block);
      const ownId = index === 0 ? dshClientId(messageId, this.clientIdScope)
        : `${dshClientId(messageId, this.clientIdScope)}:${String(index)}`;
      await this.persist(ownId, item);
      index += 1;
    }
    this.stepPersisted = true;
    this.stepThinking = "";
    this.stepResult = "";
    this.stepToolStarts.clear();
  }

  /**
   * A step can end without an assistant/message (abort, failure). History
   * export never uploads such a step, so its streamed content is persisted with
   * random client_ids only to keep the live record complete.
   */
  private async persistUnmatchedStep(): Promise<void> {
    if (this.stepPersisted) {
      this.resetStep();
      return;
    }
    const items: MessageItem[] = [];
    if (this.stepThinking.trim()) items.push({ type: MessageItemType.THINKING, thinking_item: { text: this.stepThinking } });
    if (this.stepResult.trim()) items.push({ type: MessageItemType.TEXT, text_item: { text: this.stepResult } });
    for (const [callId, call] of this.stepToolStarts) {
      items.push(toolStartItem(callId, call.name, argsJson(call.args)));
    }
    for (const item of items) await this.persist(randomUUID(), item, { random: true });
    this.resetStep();
  }

  /**
   * Write one item. The segment's first write consumes the scoped segment id
   * instead of its own id; random-id writes never consume it because they are
   * not part of any uploaded history message.
   */
  private async persist(clientId: string, item: MessageItem, options?: { readonly random?: boolean }): Promise<void> {
    const id = options?.random ? this.assignClientId(clientId, true)
      : this.assignedIds.get(clientId) ?? this.assignClientId(clientId, false);
    await (await this.stream()).persistItem({ clientId: id, item });
    this.persistedIds.add(id);
  }

  private assignClientId(ownId: string, random: boolean): string {
    if (random || this.segmentFirstId === undefined) return ownId;
    const segmentId = dshClientId(this.segmentFirstId, this.clientIdScope);
    if (!this.segmentFirstIdUsed) {
      this.segmentFirstIdUsed = true;
      return segmentId;
    }
    // Only the item that consumed the segment id may carry it.
    return ownId === segmentId ? `${ownId}:0` : ownId;
  }

  private async appendThinking(step: number, delta: string): Promise<void> {
    if (this.thinkingStep !== undefined && this.thinkingStep !== step) await this.closeThinking();
    if (this.resultStep !== undefined) await this.closeResult();
    this.thinkingStep = step;
    this.thinkingSnapshot += delta;
    await (await this.stream()).sendThinking(this.thinkingSnapshot);
  }

  private async appendResult(step: number, delta: string): Promise<void> {
    if (this.resultStep !== undefined && this.resultStep !== step) await this.closeResult();
    this.resultStep = step;
    this.resultSnapshot += delta;
    await (await this.stream()).sendResult(this.resultSnapshot);
  }

  private async finishResult(step: number, text: string): Promise<void> {
    if (this.resultStep !== undefined && this.resultStep !== step) await this.closeResult();
    if (text === "") {
      if (this.resultStep === step) await this.closeResult();
      return;
    }
    this.resultStep = step;
    this.resultSnapshot = text;
    await (await this.stream()).sendResult(text, { end: true });
    this.finalResultPersisted = true;
    this.resultStep = undefined;
    this.resultSnapshot = "";
  }

  private async closeThinking(): Promise<void> {
    if (this.thinkingStep === undefined) return;
    const text = this.thinkingSnapshot;
    this.thinkingStep = undefined;
    this.thinkingSnapshot = "";
    if (text !== "") await (await this.stream()).sendThinking(text, { end: true });
  }

  private async closeResult(): Promise<void> {
    if (this.resultStep === undefined) return;
    const text = this.resultSnapshot;
    this.resultStep = undefined;
    this.resultSnapshot = "";
    if (text !== "") {
      await (await this.stream()).sendResult(text, { end: true });
      this.finalResultPersisted = true;
    }
  }

  private async finishOpenNodes(): Promise<void> {
    await this.closeThinking();
    await this.closeResult();
  }

  private enqueue(task: () => Promise<void>): void {
    this.tail = this.tail.then(async () => { if (this.isCurrent()) await task(); })
      .catch((error: unknown) => this.isCurrent() ? this.breakStream(error) : undefined);
  }

  private stream(): Promise<OutboundStream> {
    if (!this.isCurrent()) return Promise.reject(new Error("HermitKit 绑定已改变，旧回复已失效。"));
    this.streamPromise ??= this.client.createStream(this.to, {
      contextToken: this.contextToken,
      sessionId: this.sessionId,
      persist: "manual",
      buffered: true,
    }).then(async stream => {
      if (!this.isCurrent()) { await stream.abort("binding changed"); throw new Error("HermitKit 绑定已改变，旧回复已失效。"); }
      this.rootId = stream.rootId;
      return stream;
    });
    return this.streamPromise;
  }

  private async breakStream(error: unknown): Promise<void> {
    if (!this.streamFailed) this.onError(error);
    this.streamFailed = true;
    this.thinkingStep = undefined;
    this.thinkingSnapshot = "";
    this.resultStep = undefined;
    this.resultSnapshot = "";
    this.toolCalls.clear();
    this.autoCompletedToolCalls.clear();
    if (this.streamPromise === undefined) return;
    try {
      await (await this.streamPromise).abort(error instanceof Error ? error.message : "stream failed");
    } catch {
      // A failed stream may also reject its abort request; no further recovery is available there.
    }
  }

  private async sendFallback(text: string): Promise<void> {
    if (!this.isCurrent() || text.trim() === "") return;
    // Reuse both success and failure: a rejected HTTP send must not become a
    // successful completion merely because another path attempts the fallback.
    this.fallbackTask ??= this.sendFallbackOnce(text);
    await this.fallbackTask;
  }

  private async sendFallbackOnce(text: string): Promise<void> {
    // The fallback becomes the only stored reply when nothing was persisted,
    // so it claims the segment id if one is known and still unused.
    const clientId = this.segmentFirstId !== undefined && !this.segmentFirstIdUsed
      ? this.assignClientId(randomUUID(), false)
      : undefined;
    await this.client.sendText(this.to, text, {
      contextToken: this.contextToken,
      sessionId: this.sessionId,
      ...(clientId ? { clientId } : {}),
      ...(this.rootId !== undefined ? { rootId: this.rootId } : {}),
    });
  }
}

function assistantItem(block: AssistantBlock): MessageItem {
  switch (block.type) {
    case "reasoning":
      return { type: MessageItemType.THINKING, thinking_item: { text: block.text } };
    case "text":
      return { type: MessageItemType.TEXT, text_item: { text: block.text } };
    case "tool-call":
      return toolStartItem(block.callId, block.name, block.argsJson);
  }
}

function toolStartItem(callId: string, name: string, args: string): MessageItem {
  return {
    type: MessageItemType.TOOL_CALL_START,
    tool_call_start_item: { tool_name: name, tool_call_id: callId, args_json: args },
  };
}

function toolResultItem(callId: string, summary: string): MessageItem {
  const bounded = summary.length > TOOL_RESULT_MAX_CHARS
    ? `${summary.slice(0, TOOL_RESULT_MAX_CHARS)}\n…(truncated)…`
    : summary;
  return { type: MessageItemType.TOOL_CALL_RESULT, tool_call_result_item: { tool_call_id: callId, summary: bounded } };
}

function argsJson(args: unknown): string {
  if (args === undefined) return "";
  if (typeof args === "string") return args;
  try {
    return JSON.stringify(args) ?? "";
  } catch {
    return String(args);
  }
}

function formatToolResult(name: string, args: unknown, result: string): string {
  const invocation = formatToolInvocation(name, args);
  return invocation === "" ? result : `${invocation}\n执行结果：\n${result}`;
}

function formatToolInvocation(name: string, args: unknown): string {
  const command = commandFromArgs(args);
  if (command !== undefined) return `工具：${name}\n执行命令：${command}`;
  const serialized = prettyToolValue(args);
  if (serialized === "") return `工具：${name}`;
  return `工具：${name}\n调用参数：\n${serialized}`;
}

function commandFromArgs(args: unknown): string | undefined {
  if (typeof args === "string") return args.trim() || undefined;
  if (!args || typeof args !== "object") return undefined;
  const record = args as Record<string, unknown>;
  for (const key of ["command", "cmd", "command_line", "script"]) {
    if (typeof record[key] === "string" && record[key].trim() !== "") return record[key].trim();
  }
  return undefined;
}

function prettyToolValue(value: unknown): string {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}
