import type { HermitKitCompleteTurnOptions, MessageItem } from "@hermitkit/hermitkit-channel-sdk";
import type {
  OutboundClient,
  OutboundStream,
  OutboundStreamOptions,
  OutboundTextOptions,
} from "./outbound-stream.js";

export type DebugOutboundKind = "text" | "stream";

export interface DebugOutboundMessage {
  readonly kind: DebugOutboundKind;
  readonly action: string;
  readonly to: string;
  readonly sessionId: string;
  readonly contextToken?: string;
  readonly text?: string;
  readonly end?: boolean;
  /** client_id the message would be stored under (persist / text only). */
  readonly clientId?: string;
}

/** Captures channel output while exercising the real DSH routing path. */
export class DebugOutboundClient implements OutboundClient {
  private readonly captured: DebugOutboundMessage[] = [];

  get messages(): readonly DebugOutboundMessage[] {
    return this.captured;
  }

  /** Debug replies are captured locally and must not trigger real reminders. */
  completeTurn(_to: string, _options: HermitKitCompleteTurnOptions): void {}

  async createStream(to: string, options?: OutboundStreamOptions): Promise<OutboundStream> {
    const stream = new DebugOutboundStream(to, options, (message) => this.captured.push(message));
    this.captured.push(stream.startMessage);
    return stream;
  }

  async sendText(to: string, text: string, options?: OutboundTextOptions): Promise<{ messageId: string }> {
    this.captured.push({
      kind: "text",
      action: "message",
      to,
      sessionId: options?.sessionId ?? "",
      ...(options?.contextToken ? { contextToken: options.contextToken } : {}),
      ...(options?.clientId ? { clientId: options.clientId } : {}),
      text,
    });
    return { messageId: `debug-text-${String(this.captured.length)}` };
  }
}

class DebugOutboundStream implements OutboundStream {
  readonly startMessage: DebugOutboundMessage;

  constructor(
    private readonly to: string,
    private readonly options: OutboundStreamOptions | undefined,
    private readonly capture: (message: DebugOutboundMessage) => void,
  ) {
    this.startMessage = this.message("stream", "start");
  }

  async sendThinking(text: string, options?: { readonly end?: boolean }): Promise<void> {
    this.capture(this.message("stream", "thinking", text, options?.end));
  }

  async sendResult(text: string, options?: { readonly end?: boolean }): Promise<{ messageId: string }> {
    this.capture(this.message("stream", "result", text, options?.end));
    return { messageId: `debug-result-${Date.now()}` };
  }

  async sendToolCallStart(params: { toolName: string; toolCallId: string; args?: unknown }): Promise<void> {
    this.capture(this.message("stream", "tool_call_start", JSON.stringify({
      tool_name: params.toolName,
      tool_call_id: params.toolCallId,
      args: params.args,
    })));
  }

  async sendToolCallResult(params: { toolCallId: string; result?: unknown }): Promise<void> {
    this.capture(this.message("stream", "tool_call_result", JSON.stringify({
      tool_call_id: params.toolCallId,
      result: params.result,
    })));
  }

  async end(): Promise<void> {
    this.capture(this.message("stream", "end"));
  }

  async abort(reason?: string): Promise<void> {
    this.capture(this.message("stream", "abort", reason));
  }

  async persistItem(params: { clientId: string; item: MessageItem }): Promise<{ messageId: bigint }> {
    this.capture({ ...this.message("stream", `persist:${String(params.item.type ?? 0)}`, describeItem(params.item)), clientId: params.clientId });
    return { messageId: 0n };
  }

  private message(
    kind: DebugOutboundKind,
    action: string,
    text?: string,
    end?: boolean,
  ): DebugOutboundMessage {
    return {
      kind,
      action,
      to: this.to,
      sessionId: this.options?.sessionId ?? "",
      ...(this.options?.contextToken ? { contextToken: this.options.contextToken } : {}),
      ...(text === undefined ? {} : { text }),
      ...(end === undefined ? {} : { end }),
    };
  }
}

function describeItem(item: MessageItem): string {
  return item.text_item?.text
    ?? item.thinking_item?.text
    ?? (item.tool_call_start_item ? `[tool] ${item.tool_call_start_item.tool_name ?? ""}` : undefined)
    ?? item.tool_call_result_item?.summary
    ?? "";
}
