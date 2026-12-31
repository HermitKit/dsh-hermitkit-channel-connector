import type { Context } from "@deepseek-ai/cordis";
import type { InboundMessage } from "@hermitkit/hermitkit-channel-sdk";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TurnProgress, TurnResult } from "./dsh-adapter.js";
import { AgentBridge } from "./agent-bridge.js";
import type { OutboundClient, OutboundStream } from "./outbound-stream.js";

const adapter = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("./dsh-adapter.js", () => ({
  DshAdapter: class { send = adapter.send; },
}));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(reason: TurnResult["reason"] = "completed", emitProgress = true) {
  const result: TurnResult = { text: "final answer", reason, turn: 1 };
  const stream = {
    sendThinking: vi.fn(async () => {}),
    sendResult: vi.fn(async () => ({ messageId: "message" })),
    sendToolCallStart: vi.fn(async () => {}),
    sendToolCallResult: vi.fn(async () => {}),
    persistItem: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
  } satisfies OutboundStream;
  const client = {
    createStream: vi.fn(async () => stream),
    sendText: vi.fn(async () => ({ messageId: "text" })),
    sendItem: vi.fn(async () => {}),
    completeTurn: vi.fn(),
  } satisfies OutboundClient;
  adapter.send.mockImplementation(async (_id: string, _inbound: InboundMessage, push: (event: TurnProgress) => void) => {
    if (emitProgress) {
      push({ type: "text-delta", turn: 1, step: 1, text: result.text });
      push({ type: "assistant-message", turn: 1, step: 1, text: result.text, messageId: "native-message", blocks: [{ type: "text", text: result.text }] });
      push({ type: "turn-end", result });
    }
    return result;
  });
  const onError = vi.fn();
  const bridge = new AgentBridge({} as Context, 1_000, onError);
  const inbound: InboundMessage = {
    from: "user", sessionId: "protocol-session", localSessionId: "local-session", contextToken: "context",
    text: "question", media: [], raw: {},
  };
  return { bridge, inbound, stream, client, onError };
}

beforeEach(() => { adapter.send.mockReset(); });

describe("agent turn completion", () => {
  it("keeps the group on native fallback and never borrows a previous reply token", async () => {
    const { bridge, inbound, client } = fixture();
    client.createStream.mockRejectedValue(new Error("stream unavailable"));
    await bridge.handle({ ...inbound, groupId: "first" }, client);
    await bridge.handle({ ...inbound, groupId: "second", contextToken: undefined }, client);
    expect(client.sendItem).toHaveBeenNthCalledWith(1, "user", expect.anything(),
      expect.objectContaining({ groupId: "first", contextToken: "context" }));
    expect(client.sendItem).toHaveBeenNthCalledWith(2, "user", expect.anything(),
      expect.objectContaining({ groupId: "second", contextToken: undefined }));
  });

  it("passes the original group to plain text and error replies", async () => {
    const { bridge, inbound, client } = fixture("completed", false);
    const msg = { ...inbound, groupId: "group" };
    await bridge.handle(msg, client);
    adapter.send.mockRejectedValueOnce(new Error("failure"));
    await bridge.handle(msg, client);
    for (const n of [1, 2]) expect(client.sendText).toHaveBeenNthCalledWith(n, "user", expect.any(String),
      expect.objectContaining({ groupId: "group", contextToken: "context" }));
  });

  it("reports completion once, after all stream delivery and persistence finish", async () => {
    const { bridge, inbound, stream, client } = fixture();
    const end = deferred();
    stream.end.mockImplementationOnce(() => end.promise);
    const task = bridge.handle(inbound, client);
    await vi.waitFor(() => expect(stream.end).toHaveBeenCalledOnce());
    expect(stream.persistItem).toHaveBeenCalledOnce();
    expect(client.completeTurn).not.toHaveBeenCalled();
    end.resolve();
    await task;
    expect(client.completeTurn).toHaveBeenCalledExactlyOnceWith("user", { sessionId: "protocol-session" });
  });

  it("waits for HTTP fallback delivery when stream initialization fails", async () => {
    const { bridge, inbound, client } = fixture();
    client.createStream.mockRejectedValueOnce(new Error("stream unavailable"));
    const sent = deferred();
    client.sendItem.mockImplementationOnce(() => sent.promise);
    const task = bridge.handle(inbound, client);
    await vi.waitFor(() => expect(client.sendItem).toHaveBeenCalledOnce());
    expect(client.completeTurn).not.toHaveBeenCalled();
    sent.resolve();
    await task;
    expect(client.completeTurn).toHaveBeenCalledExactlyOnceWith("user", { sessionId: "protocol-session" });
  });

  it.each(["completed", "error"] as const)("reports completion after a final plain-text reply (reason=%s)", async reason => {
    const { bridge, inbound, client } = fixture(reason, false);
    const sent = deferred();
    client.sendText.mockImplementationOnce(async () => { await sent.promise; return { messageId: "text" }; });
    const task = bridge.handle(inbound, client);
    await vi.waitFor(() => expect(client.sendText).toHaveBeenCalledOnce());
    expect(client.completeTurn).not.toHaveBeenCalled();
    sent.resolve();
    await task;
    expect(client.completeTurn).toHaveBeenCalledExactlyOnceWith("user", { sessionId: "protocol-session" });
  });

  it("does not report cancelled turns even when their partial output was delivered", async () => {
    const { bridge, inbound, client, stream } = fixture("aborted");
    await bridge.handle(inbound, client);
    expect(stream.end).toHaveBeenCalledOnce();
    expect(client.completeTurn).not.toHaveBeenCalled();
  });

  it("discards completion if the binding changes while the last send is in flight", async () => {
    const { bridge, inbound, client, stream } = fixture();
    const end = deferred();
    stream.end.mockImplementationOnce(() => end.promise);
    let current = true;
    const task = bridge.handle(inbound, client, { isCurrent: () => current });
    await vi.waitFor(() => expect(stream.end).toHaveBeenCalledOnce());
    current = false;
    end.resolve();
    await task;
    expect(client.completeTurn).not.toHaveBeenCalled();
  });

  it("does not report completion when the final reply could not be delivered", async () => {
    const { bridge, inbound, client } = fixture("completed", false);
    client.sendText.mockRejectedValue(new Error("HTTP send failed"));
    await bridge.handle(inbound, client);
    expect(client.completeTurn).not.toHaveBeenCalled();
  });

  it("does not report a timed-out agent turn as complete after sending an error message", async () => {
    const { bridge, inbound, client } = fixture();
    adapter.send.mockRejectedValueOnce(new Error("agent timed out"));
    await bridge.handle(inbound, client);
    expect(client.sendText).toHaveBeenCalledOnce();
    expect(client.completeTurn).not.toHaveBeenCalled();
  });

  it("does not send another reply if completion reporting itself fails", async () => {
    const { bridge, inbound, client, onError } = fixture("completed", false);
    const error = new Error("session no longer enabled");
    client.completeTurn.mockImplementationOnce(() => { throw error; });
    await bridge.handle(inbound, client);
    expect(client.sendText).toHaveBeenCalledOnce();
    expect(client.completeTurn).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledWith(error);
  });
});
