import type { AssistantStreamFrame } from "@deepseek-ai/dsh-agent";
import { createToolResultMessage, ToolCallId } from "@deepseek-ai/dsh-llm";
import { SessionSeq, type SessionEvent } from "@deepseek-ai/dsh-session";
import { describe, expect, it } from "vitest";
import { CorrelatedTurnCollector } from "./dsh-adapter.js";

function event(value: unknown): SessionEvent {
  return value as SessionEvent;
}

function frame(value: unknown): AssistantStreamFrame {
  return value as AssistantStreamFrame;
}

describe("CorrelatedTurnCollector", () => {
  it("emits reasoning independently and resolves only the correlated turn", () => {
    const collector = new CorrelatedTurnCollector("message-1");
    expect(collector.accept(event({ type: "turn/start", data: { turn: 4 } }))).toEqual({});
    expect(collector.accept(event({ type: "user/message", data: { id: "other" } }))).toEqual({});
    expect(collector.accept(event({ type: "user/message", data: { id: "message-1" } }))).toEqual({ progress: { type: "turn-start", turn: 4 } });
    collector.acceptAssistantStream(frame({ type: "start", attemptId: "attempt-1", revision: 1, turn: 4, step: 1 }));
    expect(collector.acceptAssistantStream(frame({
      type: "chunk",
      attemptId: "attempt-1",
      revision: 2,
      index: 0,
      time: 1,
      chunk: { type: "reasoning-delta", index: 0, text: "分析" },
    }))).toEqual({ progress: { type: "reasoning-delta", turn: 4, step: 1, text: "分析" } });
    expect(collector.acceptAssistantStream(frame({
      type: "chunk",
      attemptId: "attempt-1",
      revision: 3,
      index: 1,
      time: 2,
      chunk: { type: "block-end", index: 0, block: { type: "reasoning", text: "分析" } },
    }))).toEqual({ progress: { type: "reasoning-end", turn: 4, step: 1 } });
    expect(collector.acceptAssistantStream(frame({
      type: "chunk",
      attemptId: "attempt-1",
      revision: 4,
      index: 2,
      time: 3,
      chunk: { type: "text-delta", index: 1, text: "答案" },
    }))).toEqual({ progress: { type: "text-delta", turn: 4, step: 1, text: "答案" } });
    collector.accept(event({
      type: "assistant/message",
      data: { turn: 4, step: 1, message: { content: [{ type: "text", text: "最终答案" }] } },
    }));
    const ended = collector.accept(event({ type: "turn/end", data: { turn: 4, reason: { kind: "completed" } } }));
    expect(ended.result).toEqual({ text: "最终答案", reason: "completed", turn: 4 });
  });

  it("forwards concrete tool call arguments and results", () => {
    const collector = new CorrelatedTurnCollector("message-1");
    collector.accept(event({ type: "turn/start", data: { turn: 2 } }));
    collector.accept(event({ type: "user/message", data: { id: "message-1" } }));

    expect(collector.accept(event({
      type: "tool/call",
      data: {
        turn: 2,
        step: 1,
        callId: "call-1",
        name: "bash",
        arguments: '{"cmd":"pwd","timeout":1000}',
      },
    })).progress).toEqual({
      type: "tool-start",
      turn: 2,
      step: 1,
      callId: "call-1",
      name: "bash",
      args: { cmd: "pwd", timeout: 1000 },
    });

    const result = createToolResultMessage({
      callId: ToolCallId("call-1"),
      content: [{ type: "text", text: "/workspace\n" }],
      isError: false,
    });
    expect(collector.accept({
      type: "tool/result",
      seq: SessionSeq(3),
      time: 1_000,
      surfaceOp: "append",
      data: {
        turn: 2,
        step: 1,
        message: result,
      },
    }).progress).toEqual({
      type: "tool-end",
      turn: 2,
      step: 1,
      callId: "call-1",
      name: "bash",
      failed: false,
      result: "/workspace\n",
      messageId: String(result.id),
    });
  });

  it("preserves an empty failed tool message and renders its error identity", () => {
    const collector = new CorrelatedTurnCollector("message-1");
    collector.accept(event({ type: "turn/start", data: { turn: 2 } }));
    collector.accept(event({ type: "user/message", data: { id: "message-1" } }));
    const message = createToolResultMessage({ callId: ToolCallId("failed-call"), content: [], isError: true });
    expect(collector.accept({
      type: "tool/result",
      seq: SessionSeq(3),
      time: 1_000,
      surfaceOp: "append",
      data: { turn: 2, step: 1, message, error: { name: "ToolError", code: "DENIED" } },
    }).progress).toMatchObject({
      type: "tool-end",
      callId: "failed-call",
      failed: true,
      result: "ToolError (DENIED)",
      messageId: String(message.id),
    });
  });
});
