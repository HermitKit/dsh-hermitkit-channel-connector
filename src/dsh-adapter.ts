import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent, AgentHandle, AssistantStreamFrame } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-agent-default-model";
import type {} from "@deepseek-ai/dsh-agent-preset-registry";
import type {} from "@deepseek-ai/dsh-permission-presets";
import type {} from "@deepseek-ai/dsh-user-approval";
import type { ImageMediaType } from "@deepseek-ai/dsh-attachment";
import { createUserMessage, type ContentBlock } from "@deepseek-ai/dsh-llm";
import { SessionId, type SessionEvent, type TurnEndReason } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-projection";
import type { InboundMedia, InboundMessage, SetModelOptions } from "@hermitkit/hermitkit-channel-sdk";
import { ForwardingApprovalGate } from "./approval-gate.js";
import type { InboundClientIdStore } from "./inbound-client-id-store.js";
import { installToolCompatibilityAliases } from "./tool-compat.js";
import { creationModelSelection, installSessionModelSelection, restoreModelSelection } from "./model-selection.js";

/** Final result used for plain-text fallback and error reporting. */
export interface TurnResult {
  readonly text: string;
  readonly reason: TurnEndReason["kind"];
  readonly turn: number;
}

/** Ordered progress emitted for the outbound stream adapter. */
export type TurnProgress =
  | { readonly type: "turn-start"; readonly turn: number }
  /** A direct user prompt spliced into the running turn; history export starts a new bot reply here. */
  | { readonly type: "user-interject"; readonly turn: number }
  | { readonly type: "reasoning-delta"; readonly turn: number; readonly step: number; readonly text: string }
  | { readonly type: "reasoning-end"; readonly turn: number; readonly step: number }
  | { readonly type: "text-delta"; readonly turn: number; readonly step: number; readonly text: string }
  | {
      readonly type: "assistant-message";
      readonly turn: number;
      readonly step: number;
      readonly text: string;
      /** DSH assistant message id; history export derives the bot client_id from it. */
      readonly messageId: string;
      /** Durable content blocks of this step (reasoning / text / tool-call), in order. */
      readonly blocks: readonly AssistantBlock[];
    }
  | { readonly type: "tool-start"; readonly turn: number; readonly step: number; readonly callId: string; readonly name: string; readonly args: unknown }
  | {
      readonly type: "tool-end";
      readonly turn: number;
      readonly step: number;
      readonly callId: string;
      readonly name: string;
      readonly failed: boolean;
      readonly result: string;
      /** DSH tool/result message id. */
      readonly messageId: string;
    }
  | { readonly type: "step-end"; readonly turn: number; readonly step: number }
  | { readonly type: "turn-end"; readonly result: TurnResult };

/** One persisted block of an assistant message, reduced to what the channel stores. */
export type AssistantBlock =
  | { readonly type: "reasoning"; readonly text: string }
  | { readonly type: "text"; readonly text: string }
  | {
      readonly type: "tool-call";
      readonly callId: string;
      readonly name: string;
      readonly args: unknown;
      /** Raw argument string, as the history exporter stores it. */
      readonly argsJson: string;
    };

export type TurnProgressListener = (progress: TurnProgress) => void;

/** Correlates session events with the exact user message submitted by one inbound event. */
export class CorrelatedTurnCollector {
  private openTurn?: number;
  private targetTurn?: number;
  private readonly resultByStep = new Map<number, string>();
  private readonly tools = new Map<string, string>();
  private readonly streams = new Map<string, { readonly turn: number; readonly step: number }>();

  constructor(private readonly messageId: string) {}

  accept(event: SessionEvent): { readonly progress?: TurnProgress; readonly result?: TurnResult } {
    if (event.type === "turn/start") {
      this.openTurn = event.data.turn;
      return {};
    }
    if (event.type === "user/message" && String(event.data.id) === this.messageId) {
      this.targetTurn = this.openTurn;
      return this.targetTurn === undefined ? {} : { progress: { type: "turn-start", turn: this.targetTurn } };
    }
    if (this.targetTurn === undefined) return {};
    const turn = eventTurn(event);
    if (turn !== undefined && turn !== this.targetTurn) return {};

    // Mirror the history exporter: another direct user prompt inside this turn
    // closes the current bot reply, so the next reply starts a new client_id.
    if (event.type === "user/message") {
      const source = (event.data as { readonly source?: { readonly kind?: unknown } }).source;
      return source?.kind === "user" ? { progress: { type: "user-interject", turn: this.targetTurn } } : {};
    }
    if (event.type === "assistant/message") {
      const message = event.data.message;
      const text = visibleText(message.content);
      this.resultByStep.set(event.data.step, text);
      return {
        progress: {
          type: "assistant-message",
          turn: this.targetTurn,
          step: event.data.step,
          text,
          messageId: String(message.id),
          blocks: assistantBlocks(message.content),
        },
      };
    }
    if (event.type === "tool/call") {
      const callId = String(event.data.callId);
      this.tools.set(callId, event.data.name);
      return {
        progress: {
          type: "tool-start",
          turn: this.targetTurn,
          step: event.data.step,
          callId,
          name: event.data.name,
          args: parseToolArguments(event.data.arguments),
        },
      };
    }
    if (event.type === "tool/result") {
      const message = event.data.message;
      const callId = String(message.toolCallId);
      const name = this.tools.get(callId) ?? "tool";
      this.tools.delete(callId);
      return {
        progress: {
          type: "tool-end",
          turn: this.targetTurn,
          step: event.data.step,
          callId,
          name,
          failed: event.data.error !== undefined || message.isError === true,
          result: renderToolResult(message, event.data.error, event.data.meta),
          messageId: String(message.id),
        },
      };
    }
    if (event.type === "step/end") {
      return { progress: { type: "step-end", turn: this.targetTurn, step: event.data.step } };
    }
    if (event.type !== "turn/end") return {};
    const text = [...this.resultByStep.entries()]
      .sort(([left], [right]) => left - right)
      .map(([, value]) => value)
      .filter(Boolean)
      .join("\n\n");
    const result = {
      text: text || turnErrorText(event.data.reason),
      reason: event.data.reason.kind,
      turn: event.data.turn,
    } satisfies TurnResult;
    return { result, progress: { type: "turn-end", result } };
  }

  /** Accept the live assistant stream introduced in DSH 0.1.5. */
  acceptAssistantStream(frame: AssistantStreamFrame): { readonly progress?: TurnProgress } {
    if (frame.type === "start") {
      this.streams.set(String(frame.attemptId), { turn: frame.turn, step: frame.step });
      return {};
    }
    if (frame.type === "end") {
      this.streams.delete(String(frame.attemptId));
      return {};
    }
    const stream = this.streams.get(String(frame.attemptId));
    if (stream === undefined || this.targetTurn === undefined || stream.turn !== this.targetTurn) return {};
    const chunk = frame.chunk;
    if (chunk.type === "reasoning-delta" && chunk.text !== "") {
      return { progress: { type: "reasoning-delta", turn: stream.turn, step: stream.step, text: chunk.text } };
    }
    if (chunk.type === "text-delta" && chunk.text !== "") {
      return { progress: { type: "text-delta", turn: stream.turn, step: stream.step, text: chunk.text } };
    }
    if (chunk.type === "block-end" && chunk.block.type === "reasoning") {
      return { progress: { type: "reasoning-end", turn: stream.turn, step: stream.step } };
    }
    return {};
  }
}

/** Sends inbound content to an existing DSH session and observes the correlated response turn. */
export class DshAdapter {
  private readonly handles = new Map<string, AgentHandle>();
  private readonly approvalGate: ForwardingApprovalGate;

  constructor(
    private readonly ctx: Context,
    private readonly turnTimeoutMs: number,
    private readonly inboundClientIds?: InboundClientIdStore,
  ) {
    if (!Number.isSafeInteger(turnTimeoutMs) || turnTimeoutMs < 1) {
      throw new Error("turnTimeoutMs must be a positive safe integer");
    }
    this.approvalGate = new ForwardingApprovalGate(this.ctx);
  }

  /**
   * @param options.recordClientId - remember the channel client_id so history
   *   upload reuses it; debug injections pass false to keep the mapping clean.
   */
  async send(
    sessionId: string,
    inbound: InboundMessage,
    onProgress: TurnProgressListener,
    options?: { readonly recordClientId?: boolean; readonly clientIdScope?: string; readonly isCurrent?: () => boolean },
  ): Promise<TurnResult> {
    const agent = await this.ensureAgent(sessionId);
    const content = await this.inboundContent(inbound);
    if (options?.isCurrent && !options.isCurrent()) throw new Error("HermitKit 绑定已改变，旧消息已失效。");
    const message = createUserMessage({ content, source: { kind: "user" } });
    if (options?.recordClientId !== false && this.inboundClientIds !== undefined) {
      if (options?.clientIdScope === undefined) throw new Error("转发消息缺少 client_id scope。");
      // Recorded before submission so the mapping exists once the message is in the log.
      await this.inboundClientIds.record(options.clientIdScope, sessionId, String(message.id), inbound.raw.client_id, options.isCurrent);
    }
    if (options?.isCurrent && !options.isCurrent()) throw new Error("HermitKit 绑定已改变，旧消息已失效。");
    const collector = new CorrelatedTurnCollector(String(message.id));
    this.approvalGate.begin(sessionId);

    try {
      return await new Promise<TurnResult>((resolve, reject) => {
        let settled = false;
        const dispose = this.ctx.on("session/event", (session, event) => {
          if (String(session.id) !== sessionId || settled) return;
          const update = collector.accept(event);
          if (update.progress !== undefined) onProgress(update.progress);
          if (update.result === undefined) return;
          settled = true;
          clearTimeout(timer);
          dispose();
          disposeStream();
          resolve(update.result);
        }, { global: true });
        const disposeStream = this.ctx.on("agent/assistant-stream", ({ agent: subject, frame }) => {
          if (subject !== agent || settled) return;
          const update = collector.acceptAssistantStream(frame);
          if (update.progress !== undefined) onProgress(update.progress);
        }, { global: true });
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          dispose();
          disposeStream();
          reject(new Error(`Timed out waiting for DSH session response after ${String(this.turnTimeoutMs)}ms`));
        }, this.turnTimeoutMs);
        try {
          agent.followup(message);
        } catch (error) {
          settled = true;
          clearTimeout(timer);
          dispose();
          disposeStream();
          reject(error);
        }
      });
    } finally {
      this.approvalGate.end(sessionId);
    }
  }

  async dispose(): Promise<void> {
    this.approvalGate.dispose();
    const handles = [...this.handles.values()].reverse();
    this.handles.clear();
    await Promise.allSettled(handles.map((handle) => handle.dispose()));
  }

  async setAccess(sessionId: string, preset: string): Promise<void> {
    const agent = await this.ensureAgent(sessionId);
    this.ctx.permissionPresets.set(agent.session, preset);
    await this.ctx.sessions.flush(agent.session);
  }

  /** Persist only this session's next selection; keep the deployment default. */
  async setModel(sessionId: string, options: SetModelOptions): Promise<void> {
    const selection = await creationModelSelection(this.ctx, options);
    const agent = await this.ensureAgent(sessionId);
    agent.session.append("model/selection", selection);
    installSessionModelSelection(this.ctx, agent, selection);
    await this.ctx.sessions.flush(agent.session);
  }

  /** Cancel the active turn for a local DSH session while keeping the session usable. */
  cancel(sessionId: string): void {
    this.ctx.agents.get(SessionId(sessionId))?.cancel({ kind: "user" });
  }

  private async ensureAgent(rawSessionId: string): Promise<Agent> {
    const sessionId = SessionId(rawSessionId);
    const existing = this.ctx.agents.get(sessionId);
    if (existing !== undefined) {
      installToolCompatibilityAliases(existing.ctx);
      return existing;
    }
    const selection = this.ctx.agentDefaultModel.currentSelection();
    const handle = await this.ctx.agents.resume({
      resumeSessionId: sessionId,
      agentOptions: { ...selection },
      setup: async (agentCtx, agent) => {
        const presets = this.ctx.agentPresets;
        const preset = "presetForSession" in presets
          ? presets.presetForSession(agent.session)
          : this.ctx.sessionProjections.stateOf(agent.session, "agentPreset");
        const presetId = typeof preset === "string" ? preset : undefined;
        await restoreModelSelection(this.ctx, agent);
        await this.ctx.agentPresets.mount(agentCtx, presetId);
        installToolCompatibilityAliases(agentCtx);
      },
    });
    this.handles.set(rawSessionId, handle);
    return handle.agent;
  }

  private async inboundContent(inbound: InboundMessage): Promise<ContentBlock[]> {
    const content: ContentBlock[] = [];
    if (inbound.text?.trim()) content.push({ type: "text", text: inbound.text });
    for (const media of inbound.media) {
      if (media.kind === "image") {
        const block = await this.imageBlock(media);
        if (block !== undefined) {
          content.push(block);
          continue;
        }
      }
      content.push({ type: "text", text: mediaDescription(media) });
    }
    if (content.length === 0) content.push({ type: "text", text: "[收到一条空消息]" });
    return content;
  }

  private async imageBlock(media: InboundMedia): Promise<ContentBlock | undefined> {
    const attachments = this.ctx.get("attachments");
    if (attachments === undefined) return undefined;
    const mediaType = imageMediaType(media);
    if (mediaType === undefined || !attachments.imageLimits.mediaTypes.includes(mediaType)) return undefined;
    const data = await readFile(media.path);
    const attachment = await attachments.saveImage({
      data,
      mediaType,
      ...(media.fileName ? { name: media.fileName } : {}),
    });
    return { type: "image", attachment };
  }
}

function visibleText(content: readonly { readonly type: string; readonly text?: string }[]): string {
  return content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("");
}

/** Keep the blocks the history exporter uploads, in the same order and with the same filters. */
function assistantBlocks(content: readonly unknown[]): AssistantBlock[] {
  const blocks: AssistantBlock[] = [];
  for (const value of content) {
    if (!value || typeof value !== "object") continue;
    const block = value as {
      readonly type?: unknown;
      readonly text?: unknown;
      readonly id?: unknown;
      readonly name?: unknown;
      readonly arguments?: unknown;
    };
    if ((block.type === "reasoning" || block.type === "text") && typeof block.text === "string" && block.text.trim() !== "") {
      blocks.push({ type: block.type, text: block.text });
    } else if (block.type === "tool-call") {
      const argsJson = typeof block.arguments === "string" ? block.arguments : "";
      blocks.push({
        type: "tool-call",
        callId: String(block.id),
        name: typeof block.name === "string" ? block.name : "tool",
        args: parseToolArguments(argsJson),
        argsJson,
      });
    }
  }
  return blocks;
}

const TOOL_RESULT_MAX_CHARS = 8_000;

function parseToolArguments(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function renderToolResult(
  block: { readonly content?: readonly unknown[] } | undefined,
  error: { readonly name: string; readonly code: string } | undefined,
  meta: unknown,
): string {
  const parts = (block?.content ?? []).map(renderToolContent).filter((value) => value !== "");
  if (parts.length === 0 && error !== undefined) {
    parts.push(`${error.name} (${error.code})`);
  }
  if (parts.length === 0 && meta !== undefined) {
    parts.push(formatToolValue(meta));
  }
  const text = parts.join("\n");
  if (text.length <= TOOL_RESULT_MAX_CHARS) return text;
  return `${text.slice(0, TOOL_RESULT_MAX_CHARS)}\n…(truncated)…`;
}

function renderToolContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const record = value as { readonly type?: unknown; readonly text?: unknown };
    if ((record.type === "text" || record.type === "reasoning") && typeof record.text === "string") {
      return record.text;
    }
  }
  return formatToolValue(value);
}

function formatToolValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function eventTurn(event: SessionEvent): number | undefined {
  if (typeof event.data !== "object" || event.data === null) return undefined;
  const turn = (event.data as { readonly turn?: unknown }).turn;
  return typeof turn === "number" ? turn : undefined;
}

function turnErrorText(reason: TurnEndReason): string {
  return reason.kind === "error" ? "DSH 处理消息时发生错误。" : "";
}

function imageMediaType(media: InboundMedia): ImageMediaType | undefined {
  const declared = media.mimeType.toLowerCase();
  if (declared === "image/png" || declared === "image/jpeg" || declared === "image/webp" || declared === "image/gif") {
    return declared;
  }
  switch (path.extname(media.fileName ?? media.path).toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".webp": return "image/webp";
    case ".gif": return "image/gif";
    default: return undefined;
  }
}

function mediaDescription(media: InboundMedia): string {
  const label = media.kind === "voice" ? "语音" : media.kind === "video" ? "视频" : media.kind === "file" ? "文件" : "图片";
  const name = media.fileName ? `，文件名：${media.fileName}` : "";
  return `[收到${label}，类型：${media.mimeType}${name}，本地路径：${media.path}]`;
}
