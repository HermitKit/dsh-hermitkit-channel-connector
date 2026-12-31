import type { HermitKitClient, HermitKitStreamSession } from "@hermitkit/hermitkit-channel-sdk";
import { describe, expect, it, vi } from "vitest";
import { DebugOutboundClient } from "./debug-outbound.js";
import { OutboundTurn } from "./outbound-stream.js";

describe("OutboundTurn", () => {
  it("captures debug output with the protocol session id", async () => {
    const client = new DebugOutboundClient();
    const stream = await client.createStream("user", { contextToken: "context", sessionId: "protocol-session" });
    await stream.sendResult("回复", { end: true });
    await stream.end();
    await client.sendText("user", "fallback", { contextToken: "context", sessionId: "protocol-session" });

    expect(JSON.stringify(client.messages)).not.toContain("contextToken");
    expect(client.messages).toEqual([
      expect.objectContaining({ kind: "stream", action: "start", sessionId: "protocol-session" }),
      expect.objectContaining({ kind: "stream", action: "result", text: "回复", end: true, sessionId: "protocol-session" }),
      expect.objectContaining({ kind: "stream", action: "end", sessionId: "protocol-session" }),
      expect.objectContaining({ kind: "text", action: "message", text: "fallback", sessionId: "protocol-session" }),
    ]);
  });

  it("sends cumulative reasoning through thinking before result", async () => {
    const sendThinking = vi.fn(async () => undefined);
    const sendResult = vi.fn(async () => ({ messageId: "message" }));
    const stream = {
      sendThinking,
      sendResult,
      sendToolCallStart: vi.fn(async () => undefined),
      sendToolCallResult: vi.fn(async () => undefined),
      end: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      persistItem: vi.fn(async () => ({ messageId: 0n })),
    } as unknown as HermitKitStreamSession;
    const client = {
      createStream: vi.fn(async () => stream),
      sendText: vi.fn(async () => ({ messageId: "fallback" })),
    } as unknown as HermitKitClient;
    const outbound = new OutboundTurn(client, "user", { contextToken: "context" }, "session-1", vi.fn());

    outbound.push({ type: "reasoning-delta", turn: 1, step: 1, text: "分" });
    outbound.push({ type: "reasoning-delta", turn: 1, step: 1, text: "析" });
    outbound.push({ type: "reasoning-end", turn: 1, step: 1 });
    outbound.push({ type: "text-delta", turn: 1, step: 1, text: "答" });
    outbound.push({ type: "text-delta", turn: 1, step: 1, text: "案" });
    outbound.push({
      type: "assistant-message",
      turn: 1,
      step: 1,
      text: "答案",
      messageId: "a1",
      blocks: [{ type: "reasoning", text: "分析" }, { type: "text", text: "答案" }],
    });
    const result = { text: "答案", reason: "completed" as const, turn: 1 };
    outbound.push({ type: "turn-end", result });
    await outbound.complete(result);

    expect(sendThinking.mock.calls).toEqual([["分"], ["分析"], ["分析", { end: true }]]);
    expect(sendResult.mock.calls).toEqual([
      ["答"], ["答案"],
      ["答案", { end: true }],
    ]);
    expect(client.createStream).toHaveBeenCalledWith("user", { contextToken: "context", sessionId: "session-1", persist: "manual", buffered: true });
    expect(stream.end).toHaveBeenCalledOnce();
    expect(client.sendText).not.toHaveBeenCalled();
  });

  it("passes each full snapshot to the buffered SDK without owning timers or splitting emoji", async () => {
    vi.useFakeTimers();
    try {
      const sendResult = vi.fn(async () => ({ messageId: "message" }));
      const stream = {
        sendThinking: vi.fn(async () => undefined),
        sendResult,
        sendToolCallStart: vi.fn(async () => undefined),
        sendToolCallResult: vi.fn(async () => undefined),
        end: vi.fn(async () => undefined),
        abort: vi.fn(async () => undefined),
        persistItem: vi.fn(async () => ({ messageId: 0n })),
      } as unknown as HermitKitStreamSession;
      const client = {
        createStream: vi.fn(async () => stream),
        sendText: vi.fn(async () => ({ messageId: "fallback" })),
      } as unknown as HermitKitClient;
      const outbound = new OutboundTurn(client, "user", {}, "session-1", vi.fn());
      const text = "🐚".repeat(47);
      outbound.push({ type: "text-delta", turn: 1, step: 1, text });
      await vi.waitFor(() => expect(sendResult).toHaveBeenCalledWith(text));
      outbound.push({ type: "text-delta", turn: 1, step: 1, text: "尾" });
      await vi.waitFor(() => expect(sendResult).toHaveBeenLastCalledWith(`${text}尾`));
      expect(sendResult.mock.calls).toEqual([[text], [`${text}尾`]]);
      expect(vi.getTimerCount()).toBe(0);
      await outbound.complete({ text: `${text}尾`, reason: "completed", turn: 1 });
      expect(sendResult).toHaveBeenLastCalledWith(`${text}尾`, { end: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards tool call arguments and concrete results", async () => {
    const sendToolCallStart = vi.fn(async () => undefined);
    const sendToolCallResult = vi.fn(async () => undefined);
    const stream = {
      sendThinking: vi.fn(async () => undefined),
      sendResult: vi.fn(async () => ({ messageId: "message" })),
      sendToolCallStart,
      sendToolCallResult,
      end: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      persistItem: vi.fn(async () => ({ messageId: 0n })),
    } as unknown as HermitKitStreamSession;
    const client = {
      createStream: vi.fn(async () => stream),
      sendText: vi.fn(async () => ({ messageId: "fallback" })),
    } as unknown as HermitKitClient;
    const outbound = new OutboundTurn(client, "user", { contextToken: "context" }, "session-1", vi.fn());

    outbound.push({
      type: "tool-start",
      turn: 1,
      step: 1,
      callId: "call-1",
      name: "bash",
      args: { cmd: "pwd" },
    });
    outbound.push({
      type: "tool-end",
      turn: 1,
      step: 1,
      callId: "call-1",
      name: "bash",
      failed: false,
      result: "/workspace",
      messageId: "r1",
    });
    const result = { text: "", reason: "completed" as const, turn: 1 };
    outbound.push({ type: "turn-end", result });
    await outbound.complete(result);

    expect(sendToolCallStart).toHaveBeenCalledWith({
      toolName: "bash",
      toolCallId: "call-1",
      args: { cmd: "pwd" },
    });
    expect(sendToolCallResult).toHaveBeenCalledWith({
      toolCallId: "call-1",
      result: "工具：bash\n执行命令：pwd\n执行结果：\n/workspace",
    });
    expect(stream.end).toHaveBeenCalledOnce();
  });

  it("completes ask_user_question and cancels the session after forwarding the start", async () => {
    const order: string[] = [];
    const sendToolCallStart = vi.fn(async () => { order.push("start"); });
    const sendToolCallResult = vi.fn(async () => { order.push("result"); });
    const stream = {
      sendThinking: vi.fn(async () => undefined),
      sendResult: vi.fn(async () => ({ messageId: "message" })),
      sendToolCallStart,
      sendToolCallResult,
      end: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
      persistItem: vi.fn(async () => ({ messageId: 0n })),
    } as unknown as HermitKitStreamSession;
    const client = {
      createStream: vi.fn(async () => stream),
      sendText: vi.fn(async () => ({ messageId: "fallback" })),
    } as unknown as HermitKitClient;
    const cancelSession = vi.fn(() => { order.push("cancel"); });
    const outbound = new OutboundTurn(client, "user", {}, "session-1", vi.fn(), cancelSession);

    outbound.push({
      type: "tool-start",
      turn: 1,
      step: 1,
      callId: "call-ask",
      name: "ask_user_question",
      args: { question: "继续吗？" },
    });
    outbound.push({
      type: "tool-end",
      turn: 1,
      step: 1,
      callId: "call-ask",
      name: "ask_user_question",
      failed: true,
      result: "cancelled",
      messageId: "r-ask",
    });
    const result = { text: "", reason: "aborted" as const, turn: 1 };
    outbound.push({ type: "turn-end", result });
    await outbound.complete(result);

    expect(order).toEqual(["start", "result", "cancel"]);
    expect(sendToolCallStart).toHaveBeenCalledWith({
      toolName: "ask_user_question",
      toolCallId: "call-ask",
      args: { question: "继续吗？" },
    });
    expect(sendToolCallResult).toHaveBeenCalledWith({
      toolCallId: "call-ask",
      result: expect.stringContaining("已取消当前会话轮次"),
    });
    expect(sendToolCallResult).toHaveBeenCalledOnce();
    expect(cancelSession).toHaveBeenCalledOnce();
  });

  it("falls back to plain text exactly once after a stream failure", async () => {
    const rootId = 7525905393341202056n;
    const stream = {
      rootId,
      sendThinking: vi.fn(async () => { throw new Error("stream unavailable"); }),
      abort: vi.fn(async () => undefined),
      persistItem: vi.fn(async () => ({ messageId: 0n })),
    } as unknown as HermitKitStreamSession;
    const client = {
      createStream: vi.fn(async () => stream),
      sendText: vi.fn(async () => ({ messageId: "fallback" })),
    } as unknown as HermitKitClient;
    const outbound = new OutboundTurn(client, "user", {}, "session-1", vi.fn());
    const result = { text: "最终回答", reason: "completed" as const, turn: 1 };
    outbound.push({ type: "reasoning-delta", turn: 1, step: 1, text: "思考" });
    outbound.push({ type: "turn-end", result });
    await outbound.complete(result);
    await outbound.complete(result);
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(client.sendText).toHaveBeenCalledWith("user", "最终回答", { contextToken: undefined, sessionId: "session-1", rootId });
  });

  it("sends a final error text when the turn produced no stream nodes", async () => {
    const client = {
      createStream: vi.fn(),
      sendText: vi.fn(async () => ({ messageId: "plain" })),
    } as unknown as HermitKitClient;
    const outbound = new OutboundTurn(client, "user", { contextToken: "token" }, "session-1", vi.fn());
    const result = { text: "DSH 处理消息时发生错误。", reason: "error" as const, turn: 1 };
    outbound.push({ type: "turn-end", result });
    await outbound.complete(result);
    expect(client.createStream).not.toHaveBeenCalled();
    expect(client.sendText).toHaveBeenCalledWith("user", result.text, { contextToken: "token", sessionId: "session-1" });
  });
});
