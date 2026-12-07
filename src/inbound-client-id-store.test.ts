import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionEvent } from "@deepseek-ai/dsh-session";
import type { InboundMessage } from "@hermitkit/hermitkit-channel-sdk";
import { DshAdapter } from "./dsh-adapter.js";
import { convertSessionEvents } from "./history-exporter.js";
import { InboundClientIdStore } from "./inbound-client-id-store.js";
import { messageClientIdScope } from "./message-client-id.js";

const binding = { userId: "user", accountId: "bot", clientIdGeneration: 1 };
const scope = messageClientIdScope(binding, "s1");

function tempStore(): InboundClientIdStore {
  return new InboundClientIdStore(path.join(mkdtempSync(path.join(tmpdir(), "dwc-cid-")), "ids"));
}

describe("InboundClientIdStore", () => {
  it("records per session and survives a restart", async () => {
    const store = tempStore();
    await store.record(scope, "local-1", "u1", "mini-cid-1");
    await store.record(scope, "local-1", "u2", "mini-cid-2");
    await store.record(scope, "local-2", "u9", "other");

    const reloaded = new InboundClientIdStore(store.directory);
    expect([...(await reloaded.lookup(scope, "local-1")).entries()]).toEqual([["u1", "mini-cid-1"], ["u2", "mini-cid-2"]]);
    expect([...(await reloaded.lookup(scope, "local-2")).entries()]).toEqual([["u9", "other"]]);
    expect((await reloaded.lookup(scope, "missing")).size).toBe(0);
  });

  it("ignores empty client_ids and writes owner-only files", async () => {
    const store = tempStore();
    await store.record(scope, "local-1", "u1", "  ");
    await store.record(scope, "local-1", "u2", undefined);
    expect((await store.lookup(scope, "local-1")).size).toBe(0);

    await store.record(scope, "local-1", "u3", "cid");
    expect(statSync(path.join(store.directory, scope, "local-1.json")).mode & 0o077).toBe(0);
  });

  it("serialises concurrent writes to one session", async () => {
    const store = tempStore();
    await Promise.all(Array.from({ length: 20 }, (_, index) => store.record(scope, "local-1", `u${String(index)}`, `c${String(index)}`)));
    const reloaded = new InboundClientIdStore(store.directory);
    expect((await reloaded.lookup(scope, "local-1")).size).toBe(20);
  });

  it("does not reuse the previous binding's persisted associations or accept a queued stale write", async () => {
    const store = tempStore();
    await store.record(scope, "session", "old-native", "old-client");
    const nextScope = messageClientIdScope({ ...binding, clientIdGeneration: 2 }, "s1");
    expect((await new InboundClientIdStore(store.directory).lookup(nextScope, "session")).size).toBe(0);
    let current = true;
    const pending = store.record(scope, "session", "late-native", "late-client", () => current);
    current = false;
    await pending;
    expect((await store.lookup(scope, "session")).has("late-native")).toBe(false);
  });

  it.each([
    messageClientIdScope({ ...binding, userId: "other-user" }, "s1"),
    messageClientIdScope({ ...binding, accountId: "other-bot" }, "s1"),
    messageClientIdScope(binding, "other-session"),
  ])("isolates cached ids when a binding identity or protocol session changes (%s)", async (otherScope) => {
    const store = tempStore();
    await store.record(scope, "local-1", "u1", "old-native-id");
    expect((await store.lookup(otherScope, "local-1")).size).toBe(0);
    await store.record(otherScope, "local-1", "u1", "new-native-id");
    const restarted = new InboundClientIdStore(store.directory);
    expect((await restarted.lookup(scope, "local-1")).get("u1")).toBe("old-native-id");
    expect((await restarted.lookup(otherScope, "local-1")).get("u1")).toBe("new-native-id");
  });

  it("leaves unscoped legacy files untouched instead of assigning them to the current bot", async () => {
    const store = tempStore();
    // A v1 file lives directly below the cache root, without a scope directory.
    const legacyBody = JSON.stringify({ version: 1, clientIds: { u1: "foreign-native-id" } });
    const oldRoot = path.dirname(store.directory);
    const isolated = new InboundClientIdStore(oldRoot);
    const oldFile = path.join(oldRoot, "local-1.json");
    writeFileSync(oldFile, legacyBody);
    expect((await isolated.lookup(scope, "local-1")).size).toBe(0);
    await isolated.record(scope, "local-1", "u2", "current-native-id");
    expect(readFileSync(oldFile, "utf8")).toBe(legacyBody);
    expect((await isolated.lookup(scope, "local-1")).get("u2")).toBe("current-native-id");
  });
});

describe("history export with inbound client_ids", () => {
  const log = [
    { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
    { type: "user/message", seq: 2, time: 2, data: { id: "u1", source: { kind: "user" }, content: [{ type: "text", text: "来自小程序" }] } },
    { type: "assistant/message", seq: 3, time: 3, data: { turn: 1, step: 1, message: { id: "a1", content: [{ type: "text", text: "好" }] } } },
    { type: "turn/end", seq: 4, time: 4, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "turn/start", seq: 5, time: 5, data: { turn: 2 } },
    { type: "user/message", seq: 6, time: 6, data: { id: "u2", source: { kind: "user" }, content: [{ type: "text", text: "本地发的" }] } },
    { type: "assistant/message", seq: 7, time: 7, data: { turn: 2, step: 1, message: { id: "a2", content: [{ type: "text", text: "嗯" }] } } },
    { type: "turn/end", seq: 8, time: 8, data: { turn: 2, reason: { kind: "completed" } } },
  ] as unknown as SessionEvent[];

  it("reuses the current scope's native id and scopes all generated user and bot ids", () => {
    const converted = convertSessionEvents(log, new Map([["u1", "mini-cid-1"]]), scope);
    expect(converted.map((message) => [message.message_type, message.client_id])).toEqual([
      [1, "mini-cid-1"],
      [2, `dsh:${scope}:a1`],
      [1, `dsh:${scope}:u2`],
      [2, `dsh:${scope}:a2`],
    ]);
  });
});

describe("DshAdapter.send client_id recording", () => {
  /** Minimal DSH context: followup() immediately logs the user message and ends the turn. */
  function fakeContext(): Context {
    type Listener = (...args: unknown[]) => void;
    const listeners = new Map<string, Listener[]>();
    const emit = (name: string, ...args: unknown[]): void => {
      for (const listener of [...(listeners.get(name) ?? [])]) listener(...args);
    };
    const session = { id: "local-1" };
    const agent = {
      ctx: { tools: { get: () => ({}) } },
      session,
      followup: (message: { id: string }) => {
        queueMicrotask(() => {
          emit("session/event", session, { type: "turn/start", data: { turn: 1 } });
          emit("session/event", session, { type: "user/message", data: { id: message.id, source: { kind: "user" }, content: [] } });
          emit("session/event", session, { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } });
        });
      },
    };
    return {
      agents: { get: () => agent },
      on: (name: string, listener: Listener) => {
        listeners.set(name, [...(listeners.get(name) ?? []), listener]);
        return () => listeners.set(name, (listeners.get(name) ?? []).filter((entry) => entry !== listener));
      },
      get: () => undefined,
    } as unknown as Context;
  }

  function inbound(clientId: string): InboundMessage {
    return { from: "user", sessionId: "s1", localSessionId: "local-1", text: "hi", media: [], raw: { client_id: clientId } };
  }

  it("records the channel client_id against the DSH message id", async () => {
    const store = tempStore();
    const record = vi.spyOn(store, "record");
    const adapter = new DshAdapter(fakeContext(), 5_000, store);

    await adapter.send("local-1", inbound("mini-cid-1"), () => undefined, { clientIdScope: scope });

    expect(record).toHaveBeenCalledOnce();
    const [recordedScope, , dshMessageId] = record.mock.calls[0];
    expect(recordedScope).toBe(scope);
    expect([...(await store.lookup(scope, "local-1")).entries()]).toEqual([[dshMessageId, "mini-cid-1"]]);
  });

  it("does not record debug injections", async () => {
    const store = tempStore();
    const adapter = new DshAdapter(fakeContext(), 5_000, store);

    await adapter.send("local-1", inbound("debug-cid"), () => undefined, { recordClientId: false });

    expect((await store.lookup(scope, "local-1")).size).toBe(0);
  });
});
