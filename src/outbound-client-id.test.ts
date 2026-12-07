import { describe, expect, it, vi } from "vitest";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { MessageItem } from "@hermitkit/hermitkit-channel-sdk";
import { CorrelatedTurnCollector, type TurnProgress } from "./dsh-adapter.js";
import { convertSessionEvents } from "./history-exporter.js";
import { OutboundTurn, type OutboundClient, type OutboundStream } from "./outbound-stream.js";

interface Persisted {
  readonly clientId: string;
  readonly item: MessageItem;
}

function harness(scope?: string): {
  readonly outbound: OutboundTurn;
  readonly persisted: Persisted[];
  readonly sendText: ReturnType<typeof vi.fn>;
  readonly client: OutboundClient;
  readonly stream: OutboundStream;
} {
  const persisted: Persisted[] = [];
  const stream: OutboundStream = {
    sendThinking: vi.fn(async () => undefined),
    sendResult: vi.fn(async () => ({ messageId: "m" })),
    sendToolCallStart: vi.fn(async () => undefined),
    sendToolCallResult: vi.fn(async () => undefined),
    persistItem: vi.fn(async (params: Persisted) => { persisted.push(params); }),
    end: vi.fn(async () => undefined),
    abort: vi.fn(async () => undefined),
  };
  const sendText = vi.fn(async () => ({ messageId: "fallback" }));
  const client: OutboundClient = { createStream: vi.fn(async () => stream), sendText, completeTurn: vi.fn() };
  return { outbound: new OutboundTurn(client, "user", undefined, "session-1", vi.fn(), undefined, scope), persisted, sendText, client, stream };
}

function events(values: readonly unknown[]): SessionEvent[] {
  return values as SessionEvent[];
}

/** Two-step turn: reasoning + tool call, then the tool result, then the final text. */
const turnLog = events([
  { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
  { type: "user/message", seq: 2, time: 1_001, data: { id: "u1", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "查一下" }] } },
  { type: "step/start", seq: 3, time: 1_002, data: { turn: 1, step: 1 } },
  {
    type: "assistant/message",
    seq: 4,
    time: 1_010,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: "a1",
        content: [
          { type: "reasoning", text: "需要跑命令" },
          { type: "tool-call", id: "call-1", name: "bash", arguments: '{"cmd":"pwd"}' },
        ],
      },
    },
  },
  { type: "tool/call", seq: 5, time: 1_011, data: { turn: 1, step: 1, callId: "call-1", name: "bash", arguments: '{"cmd":"pwd"}' } },
  {
    type: "tool/result",
    seq: 6,
    time: 1_012,
    data: {
      turn: 1,
      step: 1,
      message: { id: "r1", content: [{ type: "tool-result", toolCallId: "call-1", content: [{ type: "text", text: "/workspace" }] }] },
    },
  },
  { type: "step/end", seq: 7, time: 1_013, data: { turn: 1, step: 1 } },
  { type: "step/start", seq: 8, time: 1_014, data: { turn: 1, step: 2 } },
  {
    type: "assistant/message",
    seq: 9,
    time: 1_020,
    data: { turn: 1, step: 2, message: { id: "a2", content: [{ type: "text", text: "在 /workspace" }] } },
  },
  { type: "step/end", seq: 10, time: 1_021, data: { turn: 1, step: 2 } },
  { type: "turn/end", seq: 11, time: 1_022, data: { turn: 1, reason: { kind: "completed" } } },
]);

async function replay(log: readonly SessionEvent[], messageId = "u1", scope?: string): Promise<ReturnType<typeof harness>> {
  const h = harness(scope);
  const collector = new CorrelatedTurnCollector(messageId);
  let result: Parameters<OutboundTurn["complete"]>[0] | undefined;
  for (const event of log) {
    const update = collector.accept(event);
    if (update.progress !== undefined) h.outbound.push(update.progress as TurnProgress);
    if (update.result !== undefined) result = update.result;
  }
  await h.outbound.complete(result ?? { text: "", reason: "completed", turn: 1 });
  return h;
}

describe("live client_ids", () => {
  it("shares the binding-scoped segment id with history and scopes subsequent tool and assistant items", async () => {
    const scope = "0123456789abcdef0123456789abcdef";
    const { persisted } = await replay(turnLog, "u1", scope);
    const uploadedBot = convertSessionEvents(turnLog, undefined, scope).find((message) => message.message_type === 2);
    expect(persisted.map((entry) => entry.clientId)).toEqual([
      `dsh:${scope}:a1`, `dsh:${scope}:a1:1`, `dsh:${scope}:r1`, `dsh:${scope}:a2`,
    ]);
    expect(persisted[0].clientId).toBe(uploadedBot?.client_id);
    expect(persisted.map((entry) => entry.item)).toEqual(uploadedBot?.item_list);
  });

  it.each(["creation", "persistence"])("recovers native thinking, tools and text over HTTP after stream %s fails", async failure => {
    const scope = "0123456789abcdef0123456789abcdef";
    const { outbound, client, stream, persisted, sendText } = harness(scope);
    const recovered: Persisted[] = [];
    client.sendItem = async (_to, item, options) => { recovered.push({ clientId: options.clientId!, item }); };
    if (failure === "creation") vi.mocked(client.createStream).mockRejectedValueOnce(new Error("stream offline"));
    else vi.mocked(stream.persistItem).mockImplementationOnce(async params => { persisted.push(params); })
      .mockRejectedValueOnce(new Error("persist offline"));
    const collector = new CorrelatedTurnCollector("u1");
    for (const event of turnLog) {
      const update = collector.accept(event);
      if (update.progress) {
        outbound.push(update.progress);
        if (update.progress.type === "turn-start") outbound.push({ type: "reasoning-delta", turn: 1, step: 1, text: "needs a tool" });
      }
      if (update.result) await outbound.complete(update.result);
    }
    const stored = [...persisted, ...recovered];
    const history = convertSessionEvents(turnLog, undefined, scope).find(message => message.message_type === 2)!;
    expect(stored.map(entry => entry.clientId)).toEqual([`dsh:${scope}:a1`, `dsh:${scope}:a1:1`, `dsh:${scope}:r1`, `dsh:${scope}:a2`]);
    expect(stored.map(entry => entry.item)).toEqual(history.item_list);
    expect(new Set(stored.map(entry => entry.clientId)).size).toBe(stored.length);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("does not deliver an old reply when its binding is replaced during stream creation", async () => {
    const { client, stream, sendText, persisted } = harness();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(client.createStream).mockImplementationOnce(async () => { await pending; return stream; });
    let current = true;
    const outbound = new OutboundTurn(client, "user", undefined, "session", vi.fn(), undefined, "scope", () => current);
    outbound.push({ type: "text-delta", turn: 1, step: 1, text: "old" });
    await vi.waitFor(() => expect(client.createStream).toHaveBeenCalled());
    current = false; release();
    await outbound.complete({ text: "old", reason: "completed", turn: 1 });
    expect(sendText).not.toHaveBeenCalled();
    expect(persisted).toEqual([]);
    expect(stream.sendResult).not.toHaveBeenCalled();
  });

  it("stores the first item of the turn under the id history upload uses", async () => {
    const { persisted } = await replay(turnLog);
    const uploadedBot = convertSessionEvents(turnLog).find((message) => message.message_type === 2);

    expect(uploadedBot?.client_id).toBe("dsh:a1");
    expect(persisted[0]).toEqual(expect.objectContaining({ clientId: "dsh:a1" }));
    expect(persisted.map((entry) => entry.clientId)).toContain(uploadedBot?.client_id);
  });

  it("gives every stored item a distinct dsh: client_id", async () => {
    const { persisted } = await replay(turnLog);
    const ids = persisted.map((entry) => entry.clientId);

    expect(ids).toEqual(["dsh:a1", "dsh:a1:1", "dsh:r1", "dsh:a2"]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(persisted.map((entry) => entry.item.type)).toEqual([10, 11, 12, 1]);
  });

  it("stores the same items the history upload contains, in the same order", async () => {
    const { persisted } = await replay(turnLog);
    const uploadedBot = convertSessionEvents(turnLog).find((message) => message.message_type === 2);

    expect(persisted.map((entry) => entry.item)).toEqual(uploadedBot?.item_list);
  });

  it("starts a new segment id after a user prompt spliced into the turn", async () => {
    const spliced = events([
      { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
      { type: "user/message", seq: 2, time: 1_001, data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "一" }] } },
      { type: "assistant/message", seq: 3, time: 1_010, data: { turn: 1, step: 1, message: { id: "a1", content: [{ type: "text", text: "甲" }] } } },
      { type: "user/message", seq: 4, time: 1_011, data: { turn: 1, id: "u2", source: { kind: "user" }, content: [{ type: "text", text: "二" }] } },
      { type: "assistant/message", seq: 5, time: 1_020, data: { turn: 1, step: 2, message: { id: "a2", content: [{ type: "text", text: "乙" }] } } },
      { type: "turn/end", seq: 6, time: 1_021, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    const { persisted } = await replay(spliced);
    const uploadedBots = convertSessionEvents(spliced).filter((message) => message.message_type === 2);

    expect(uploadedBots.map((message) => message.client_id)).toEqual(["dsh:a1", "dsh:a2"]);
    expect(persisted.map((entry) => entry.clientId)).toEqual(["dsh:a1", "dsh:a2"]);
  });

  it("hands the segment id to the first stored item when the first step stores nothing", async () => {
    const log = events([
      { type: "turn/start", seq: 1, time: 1_000, data: { turn: 1 } },
      { type: "user/message", seq: 2, time: 1_001, data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "一" }] } },
      { type: "assistant/message", seq: 3, time: 1_010, data: { turn: 1, step: 1, message: { id: "a1", content: [{ type: "text", text: "  " }] } } },
      { type: "assistant/message", seq: 4, time: 1_020, data: { turn: 1, step: 2, message: { id: "a2", content: [{ type: "text", text: "乙" }] } } },
      { type: "turn/end", seq: 5, time: 1_021, data: { turn: 1, reason: { kind: "completed" } } },
    ]);
    const { persisted } = await replay(log);
    const uploadedBot = convertSessionEvents(log).find((message) => message.message_type === 2);

    expect(uploadedBot?.client_id).toBe("dsh:a1");
    expect(persisted.map((entry) => entry.clientId)).toEqual(["dsh:a1"]);
  });

  it("persists an interrupted step with random ids and keeps the segment id free", async () => {
    const { outbound, persisted } = harness();
    outbound.push({ type: "turn-start", turn: 1 });
    outbound.push({ type: "text-delta", turn: 1, step: 1, text: "写到一半" });
    const result = { text: "写到一半", reason: "aborted" as const, turn: 1 };
    outbound.push({ type: "turn-end", result });
    await outbound.complete(result);

    expect(persisted).toHaveLength(1);
    expect(persisted[0].clientId.startsWith("dsh:")).toBe(false);
    expect(persisted[0].item).toEqual({ type: 1, text_item: { text: "写到一半" } });
  });

  it("lets the plain-text fallback claim the unused segment id", async () => {
    const { outbound, sendText } = harness();
    outbound.push({ type: "turn-start", turn: 1 });
    // The first assistant message has no storable content, then the turn fails:
    // the fallback is the only stored reply and must take dsh:{first id}.
    outbound.push({ type: "assistant-message", turn: 1, step: 1, text: "", messageId: "a1", blocks: [] });
    await outbound.fail(new Error("boom"));

    expect(sendText).toHaveBeenCalledWith("user", expect.any(String), expect.objectContaining({ clientId: "dsh:a1" }));
  });

  it("does not reuse the segment id for the fallback once an item took it", async () => {
    const { outbound, sendText, persisted } = harness();
    outbound.push({ type: "turn-start", turn: 1 });
    outbound.push({ type: "assistant-message", turn: 1, step: 1, text: "甲", messageId: "a1", blocks: [{ type: "text", text: "甲" }] });
    await outbound.fail(new Error("boom"));

    expect(persisted.map((entry) => entry.clientId)).toEqual(["dsh:a1"]);
    expect(sendText).toHaveBeenCalledWith("user", expect.any(String), expect.not.objectContaining({ clientId: expect.anything() }));
  });
});
