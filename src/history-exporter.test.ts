import type { Context } from "@deepseek-ai/cordis";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import { describe, expect, it } from "vitest";
import { convertHistorySnapshot, convertSessionEvents, HistoryExporter } from "./history-exporter.js";

function events(values: readonly unknown[]): SessionEvent[] {
  return values as SessionEvent[];
}

const sampleLog = events([
  { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
  { type: "system/message", seq: 2, time: 1_000, data: { turn: 1, step: 1, message: { id: "sys", content: [] } } },
  {
    type: "user/message",
    seq: 3,
    time: 1_001,
    data: { id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "列出文件" }] },
  },
  {
    type: "user/message",
    seq: 4,
    time: 1_002,
    data: { id: "inject", role: "user", source: { kind: "plugin", plugin: "x" }, content: [{ type: "text", text: "ctx" }] },
  },
  {
    type: "assistant/message",
    seq: 5,
    time: 1_010,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "a1",
        role: "assistant",
        content: [
          { type: "reasoning", text: "想一下" },
          { type: "tool-call", id: "call-1", name: "shell", arguments: "{\"command\":\"ls\"}" },
        ],
      },
    },
  },
  {
    type: "tool/result",
    seq: 6,
    time: 1_011,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "r1",
        role: "tool",
        toolCallId: "call-1",
        source: { kind: "tool", callId: "call-1" },
        content: [{ type: "text", text: "a.txt" }],
      },
    },
  },
  {
    type: "assistant/message",
    seq: 7,
    time: 1_020,
    data: { turn: 1, step: 2, message: { id: "a2", role: "assistant", content: [{ type: "text", text: "有 a.txt" }] } },
  },
  { type: "turn/end", seq: 8, time: 1_021, data: { turn: 1, reason: { kind: "completed" } } },
  { type: "turn/start", seq: 9, time: 2_000, data: { turn: 2 } },
  {
    type: "user/message",
    seq: 10,
    time: 2_001,
    data: { id: "u2", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "谢谢" }] },
  },
  { type: "turn/end", seq: 11, time: 2_002, data: { turn: 2, reason: { kind: "aborted", reason: { kind: "user" } } } },
]);

describe("convertSessionEvents", () => {
  it("maps direct prompts to user messages and folds one turn's output into one bot message", () => {
    expect(convertSessionEvents(sampleLog)).toEqual([
      {
        client_id: "dsh:u1",
        message_type: 1,
        create_time_ms: 1_001,
        item_list: [{ type: 1, text_item: { text: "列出文件" } }],
      },
      {
        client_id: "dsh:a1",
        message_type: 2,
        create_time_ms: 1_010,
        item_list: [
          { type: 10, thinking_item: { text: "想一下" } },
          {
            type: 11,
            tool_call_start_item: { tool_name: "shell", tool_call_id: "call-1", args_json: "{\"command\":\"ls\"}" },
          },
          { type: 12, tool_call_result_item: { tool_call_id: "call-1", summary: "a.txt" } },
          { type: 1, text_item: { text: "有 a.txt" } },
        ],
      },
      {
        client_id: "dsh:u2",
        message_type: 1,
        create_time_ms: 2_001,
        item_list: [{ type: 1, text_item: { text: "谢谢" } }],
      },
    ]);
  });

  it("produces stable client ids across repeated exports", () => {
    expect(convertSessionEvents(sampleLog)).toEqual(convertSessionEvents(sampleLog));
  });

  it("splits bot replies by the event turn even when turn boundaries are missing", () => {
    const converted = convertSessionEvents(events([
      { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
      {
        type: "assistant/message",
        seq: 2,
        time: 1_010,
        data: { turn: 1, step: 1, message: { id: "a1", content: [{ type: "text", text: "第一轮" }] } },
      },
      // turn/end of turn 1 and turn/start of turn 2 are missing from the log.
      {
        type: "assistant/message",
        seq: 3,
        time: 2_010,
        data: { turn: 2, step: 1, message: { id: "a2", content: [{ type: "text", text: "第二轮" }] } },
      },
      { type: "turn/end", seq: 4, time: 2_020, data: { turn: 2, reason: { kind: "completed" } } },
    ]));
    expect(converted).toEqual([
      { client_id: "dsh:a1", message_type: 2, create_time_ms: 1_010, item_list: [{ type: 1, text_item: { text: "第一轮" } }] },
      { client_id: "dsh:a2", message_type: 2, create_time_ms: 2_010, item_list: [{ type: 1, text_item: { text: "第二轮" } }] },
    ]);
  });

  it("holds back the reply of a running turn until the turn ends", () => {
    const running = [
      { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
      { type: "user/message", seq: 2, time: 1_001, data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "你好" }] } },
      {
        type: "assistant/message",
        seq: 3,
        time: 1_010,
        data: { turn: 1, step: 1, message: { id: "a1", content: [{ type: "text", text: "前半" }] } },
      },
    ];
    expect(convertSessionEvents(events(running)).map((message) => message.client_id)).toEqual(["dsh:u1"]);
    expect(convertHistorySnapshot(events(running)).pendingClientIds).toEqual(["dsh:a1"]);

    const finished = convertSessionEvents(events([
      ...running,
      {
        type: "assistant/message",
        seq: 4,
        time: 1_020,
        data: { turn: 1, step: 2, message: { id: "a2", content: [{ type: "text", text: "后半" }] } },
      },
      { type: "turn/end", seq: 5, time: 1_030, data: { turn: 1, reason: { kind: "completed" } } },
    ]));
    expect(finished.map((message) => message.client_id)).toEqual(["dsh:u1", "dsh:a1"]);
    expect(finished[1].item_list).toEqual([
      { type: 1, text_item: { text: "前半" } },
      { type: 1, text_item: { text: "后半" } },
    ]);
    const finishedSnapshot = convertHistorySnapshot(events([
      ...running,
      { type: "turn/end", seq: 4, time: 1_030, data: { turn: 1, reason: { kind: "completed" } } },
    ]));
    expect(finishedSnapshot.pendingClientIds).toEqual([]);
    expect(finishedSnapshot.updateTime).toBe(1_030);
    expect(finishedSnapshot.messages[1].create_time_ms).toBe(1_010);
  });

  it("treats an earlier turn without turn/end as finished once a newer turn starts", () => {
    const converted = convertSessionEvents(events([
      {
        type: "assistant/message",
        seq: 1,
        time: 1_010,
        data: { turn: 1, step: 1, message: { id: "a1", content: [{ type: "text", text: "旧轮" }] } },
      },
      { type: "turn/start", seq: 2, time: 2_000, data: { turn: 2 } },
      {
        type: "assistant/message",
        seq: 3,
        time: 2_010,
        data: { turn: 2, step: 1, message: { id: "a2", content: [{ type: "text", text: "进行中" }] } },
      },
    ]));
    expect(converted.map((message) => message.client_id)).toEqual(["dsh:a1"]);
  });

  it("does not attach a tool result from another turn to the current reply", () => {
    const converted = convertSessionEvents(events([
      {
        type: "assistant/message",
        seq: 1,
        time: 1_010,
        data: {
          turn: 1,
          step: 1,
          message: { id: "a1", content: [{ type: "tool-call", id: "call-1", name: "shell", arguments: "{}" }] },
        },
      },
      {
        type: "tool/result",
        seq: 2,
        time: 1_011,
        data: {
          turn: 2,
          step: 1,
          message: { id: "r1", role: "tool", toolCallId: "call-1", content: [{ type: "text", text: "x" }] },
        },
      },
    ]));
    expect(converted).toHaveLength(1);
    expect(converted[0].item_list.map((item) => item.type)).toEqual([11]);
  });

  it("renders attachments as placeholders and skips empty prompts", () => {
    const converted = convertSessionEvents(events([
      { type: "user/message", seq: 1, time: 5, data: { id: "u1", source: { kind: "user" }, content: [] } },
      {
        type: "user/message",
        seq: 2,
        time: 6,
        data: { id: "u2", source: { kind: "user" }, content: [{ type: "image" }, { type: "text", text: "看图" }] },
      },
    ]));
    expect(converted).toEqual([
      { client_id: "dsh:u2", message_type: 1, create_time_ms: 6, item_list: [{ type: 1, text_item: { text: "[图片]\n看图" } }] },
    ]);
  });
});

describe("HistoryExporter", () => {
  it("exports every message of the session log", async () => {
    let requested: unknown;
    const ctx = {
      sessionQuery: {
        readSession: async (sessionId: unknown) => {
          requested = sessionId;
          return { events: sampleLog };
        },
      },
    } as unknown as Context;

    const exported = await new HistoryExporter(ctx).export("local-1");

    expect(requested).toBe("local-1");
    expect(exported.map((message) => message.client_id)).toEqual(["dsh:u1", "dsh:a1", "dsh:u2"]);
  });
});
