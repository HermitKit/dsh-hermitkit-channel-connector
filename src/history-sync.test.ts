import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ImportHistoryMessage } from "@hermitkit/hermitkit-channel-sdk";
import type { CatalogSession } from "./session-catalog.js";
import type { HistorySnapshot } from "./history-exporter.js";
import type { HistorySyncCheckpoint } from "./types.js";
import { HistorySynchronizer } from "./history-sync.js";

const workers: HistorySynchronizer[] = [];
const releases: (() => void)[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
});
afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  await Promise.all(workers.splice(0).map((worker) => worker.stop()));
  vi.useRealTimers();
});

function session(id: string, updateTime = 100): CatalogSession {
  return {
    id, title: id, createdAt: 1, updateTime, workDir: "/work", workspace: "work",
    archived: false, origin: "user", live: true, persisted: true,
  };
}

function message(id: string, time = 100): ImportHistoryMessage {
  return {
    client_id: "dsh:" + id, create_time_ms: time, message_type: 1,
    item_list: [{ type: 1, text_item: { text: id } }],
  };
}

function snapshot(messages: ImportHistoryMessage[], pendingClientIds: string[] = [], updateTime = 100): HistorySnapshot {
  return { messages, pendingClientIds, updateTime };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  releases.push(release);
  return { promise, release };
}

function checkpoint(lastSyncTime = 500, pendingReplies: string[] = []): HistorySyncCheckpoint {
  return { lastSyncTime, pendingReplies };
}

function fixture(initial?: Record<string, HistorySyncCheckpoint>) {
  const state = structuredClone(initial ?? {});
  let initialized = initial !== undefined;
  let current = true;
  let sessions: CatalogSession[] = [session("a"), session("b")];
  const snapshots = new Map<string, HistorySnapshot>([
    ["a", snapshot([message("a")])], ["b", snapshot([message("b")])],
  ]);
  const mappings = new Map<string, { enabled: boolean; sessionId: string }>();
  let heartbeat: number | undefined;
  const activity = new Map<string, number>();
  const blocked = new Set<string>();
  const initialize = vi.fn(async (_binding: unknown) => {
    if (!current) return false;
    initialized = true;
    return true;
  });
  const save = vi.fn(async (_binding: unknown, id: string, next: HistorySyncCheckpoint) => {
    if (!current) return false;
    initialized = true;
    state[id] = structuredClone(next);
    return true;
  });
  const client = {
    get lastSyncHeartbeatAt() { return heartbeat; },
    getSessionId: vi.fn((id: string) => mappings.get(id)?.enabled ? mappings.get(id)!.sessionId : ""),
    enableSessionId: vi.fn(async (id: string) => {
      const mapping = mappings.get(id) ?? { enabled: true, sessionId: "protocol-" + id };
      mapping.enabled = true;
      mappings.set(id, mapping);
      return mapping.sessionId;
    }),
    importHistoryMsgs: vi.fn(async (_id: string, _messages: ImportHistoryMessage[]) => 0),
  };
  const catalog = {
    listForHistorySync: vi.fn(async () => sessions.map((value) => ({
      ...value, updateTime: Math.max(value.updateTime, activity.get(value.id) ?? 0),
    }))),
    recordActivity: vi.fn((id: string, time: number) => activity.set(id, time)),
  };
  const exporter = {
    snapshot: vi.fn(async (id: string) => snapshots.get(id) ?? snapshot([])),
  };
  const errors = vi.fn();
  const create = () => {
    const worker = new HistorySynchronizer({
      binding: { accountId: "account", userId: "user", boundAt: 1 },
      bindings: {
        hasHistorySync: () => initialized, getHistorySync: (id) => structuredClone(state[id]),
        initializeHistorySync: initialize, saveHistorySync: save,
      },
      client, catalog, exporter, isCurrent: () => current,
      canSyncSession: (id) => !blocked.has(id), onError: errors,
    });
    workers.push(worker);
    return worker;
  };
  return {
    client, catalog, exporter, snapshots, mappings, blocked, initialize, save, errors, create,
    checkpoint: (id = "a") => state[id],
    setSessions: (value: CatalogSession[]) => { sessions = value; },
    retire: () => { current = false; },
    heartbeat: () => { heartbeat = Date.now(); },
  };
}

describe("per-session history synchronization", () => {
  it("uploads every session after binding and exposes completed/total until all uploads succeed", async () => {
    const f = fixture();
    const upload = gate();
    f.client.importHistoryMsgs.mockImplementationOnce(async () => 0)
      .mockImplementationOnce(async () => { await upload.promise; return 0; });
    const worker = f.create();
    worker.start();
    const work = worker.tick();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(2));
    expect(worker.status()).toMatchObject({ phase: "initial", completed: 1, total: 2 });
    expect(f.checkpoint("a")).toEqual(checkpoint(999));
    expect(f.checkpoint("b")).toBeUndefined();
    upload.release();
    await work;
    expect(f.client.enableSessionId.mock.calls).toEqual([["a"], ["b"]]);
    expect(worker.status()).toEqual({ phase: "idle", completed: 2, total: 2 });
    expect(f.checkpoint("a")).toEqual(checkpoint(999));
    expect(f.checkpoint("b")).toEqual(checkpoint(999));
  });

  it.each(["initial", "incremental"] as const)("limits %s synchronization to fifteen sessions and fills each freed slot", async (mode) => {
    const ids = Array.from({ length: 18 }, (_, i) => "session-" + String(i));
    const f = fixture(mode === "initial" ? undefined : Object.fromEntries(ids.map((id) => [id, checkpoint()])));
    f.setSessions(ids.map((id) => session(id, 800)));
    const uploads = new Map(ids.map((id) => ["protocol-" + id, gate()]));
    for (const id of ids) {
      f.mappings.set(id, { enabled: true, sessionId: "protocol-" + id });
      f.snapshots.set(id, snapshot([message(id, 800)], ["pending-" + id], 800));
    }
    let active = 0;
    let peak = 0;
    f.client.importHistoryMsgs.mockImplementation(async (id) => {
      active += 1;
      peak = Math.max(peak, active);
      await uploads.get(id)!.promise;
      active -= 1;
      return 0;
    });
    const worker = f.create();
    worker.start();
    const work = worker.tick();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(15));
    expect(f.exporter.snapshot).toHaveBeenCalledTimes(15);
    expect(worker.status()).toMatchObject({ completed: 0, total: 18 });
    expect(f.checkpoint("session-3")?.lastSyncTime).toBe(mode === "initial" ? undefined : 500);

    uploads.get("protocol-session-3")!.release();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(16));
    expect(worker.status()).toMatchObject({ completed: 1, total: 18 });
    expect(active).toBe(15);
    expect(f.save).toHaveBeenCalledOnce();
    expect(f.checkpoint("session-3")).toEqual(checkpoint(999, ["pending-session-3"]));
    for (const upload of uploads.values()) upload.release();
    await work;
    expect(peak).toBe(15);
    expect(active).toBe(0);
    expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(18);
    expect(worker.status()).toEqual({ phase: "idle", completed: 18, total: 18 });
    for (const id of ids) expect(f.checkpoint(id)).toEqual(checkpoint(999, ["pending-" + id]));
  });

  it("uploads batches in order within a session while another session completes independently", async () => {
    const f = fixture();
    for (const id of ["a", "b"]) {
      f.snapshots.set(id, snapshot(Array.from({ length: 41 }, (_, i) => message(id + String(i), i + 1))));
    }
    const first = gate();
    const second = gate();
    f.client.importHistoryMsgs.mockImplementation(async (id, messages) => {
      if (messages.length === 40) await (id === "protocol-a" ? first : second).promise;
      return 0;
    });
    const worker = f.create();
    worker.start();
    const work = worker.tick();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(2));
    second.release();
    await vi.waitFor(() => expect(worker.status().completed).toBe(1));
    const batchSizes = (id: string) => f.client.importHistoryMsgs.mock.calls
      .filter(([sessionId]) => sessionId === id).map(([, messages]) => messages.length);
    expect(batchSizes("protocol-a")).toEqual([40]);
    expect(batchSizes("protocol-b")).toEqual([40, 1]);
    expect(f.checkpoint("a")).toBeUndefined();
    expect(f.checkpoint("b")).toEqual(checkpoint(999));
    first.release();
    await work;
    expect(batchSizes("protocol-a")).toEqual([40, 1]);
    expect(worker.status()).toMatchObject({ phase: "idle", completed: 2, total: 2 });
  });

  it("uploads only changed sessions and messages strictly after x, deferring this scan's new messages", async () => {
    const f = fixture({ a: checkpoint(), b: checkpoint() });
    f.mappings.set("a", { enabled: true, sessionId: "protocol-a" });
    f.mappings.set("b", { enabled: true, sessionId: "protocol-b" });
    const worker = f.create();
    worker.start();
    await worker.tick(); // One restart reconciliation; does not upload the old messages.
    f.exporter.snapshot.mockClear();
    f.client.importHistoryMsgs.mockClear();
    f.setSessions([session("a", 1_500), session("b", 999)]);
    f.snapshots.set("a", snapshot([
      message("old", 998), message("equal", 999), message("new", 1_500), message("during-scan", 2_000),
    ], [], 2_000));
    vi.setSystemTime(2_000);
    await worker.tick();
    expect(f.exporter.snapshot.mock.calls).toEqual([["a"]]);
    expect(f.client.importHistoryMsgs.mock.calls).toEqual([["protocol-a", [message("new", 1_500)]]]);
    expect(f.checkpoint()?.lastSyncTime).toBe(1_999);
    expect(f.checkpoint("b")?.lastSyncTime).toBe(999);
    vi.setSystemTime(3_000);
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenLastCalledWith("protocol-a", [message("during-scan", 2_000)]);
  });

  it("lets an in-flight upload finish after heartbeat expiry without overlapping or advancing x past its scan", async () => {
    const f = fixture();
    f.heartbeat();
    f.setSessions([session("a")]);
    const upload = gate();
    f.client.importHistoryMsgs.mockImplementationOnce(async () => { await upload.promise; return 0; });
    const worker = f.create();
    worker.start();
    const work = worker.tick();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(70_000);
    expect(f.catalog.listForHistorySync).toHaveBeenCalledOnce();
    upload.release();
    await work;
    expect(f.checkpoint()?.lastSyncTime).toBe(999);
    f.snapshots.set("a", snapshot([message("after-snapshot", 10_000)], [], 10_000));
    f.setSessions([session("a", 10_000)]);
    f.heartbeat();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.client.importHistoryMsgs).toHaveBeenLastCalledWith("protocol-a", [message("after-snapshot", 10_000)]);
    expect(f.catalog.listForHistorySync).toHaveBeenCalledTimes(2);
  });

  it("keeps the startup sync but skips timer scans until a heartbeat arrives", async () => {
    const f = fixture();
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(2);
    const previous = f.checkpoint("a");
    f.catalog.listForHistorySync.mockClear();
    f.client.importHistoryMsgs.mockClear();
    f.exporter.snapshot.mockClear();
    f.save.mockClear();
    f.setSessions([session("a", 2_000), session("b")]);
    f.snapshots.set("a", snapshot([message("new", 2_000)], [], 2_000));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.catalog.listForHistorySync).not.toHaveBeenCalled();
    expect(f.exporter.snapshot).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.checkpoint("a")).toEqual(previous);
    f.heartbeat();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [message("new", 2_000)]);
    expect(f.checkpoint("a")?.lastSyncTime).toBe(20_999);
  });

  it("allows heartbeats exactly one minute old, pauses after expiry and resumes on a new heartbeat", async () => {
    const f = fixture();
    f.heartbeat();
    const worker = f.create();
    worker.start();
    await worker.tick();
    f.catalog.listForHistorySync.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(f.catalog.listForHistorySync).toHaveBeenCalledTimes(6);
    const previous = f.checkpoint("a");
    f.catalog.listForHistorySync.mockClear();
    f.client.importHistoryMsgs.mockClear();
    f.exporter.snapshot.mockClear();
    f.save.mockClear();
    f.setSessions([session("a", 62_000), session("b")]);
    f.snapshots.set("a", snapshot([message("after-expiry", 62_000)], [], 62_000));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.catalog.listForHistorySync).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).not.toHaveBeenCalled();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.checkpoint("a")).toEqual(previous);
    f.heartbeat();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [message("after-expiry", 62_000)]);
    expect(f.checkpoint("a")?.lastSyncTime).toBe(80_999);
  });

  it("pauses timer retries of a failed startup session until a heartbeat arrives", async () => {
    const f = fixture();
    f.client.importHistoryMsgs.mockResolvedValueOnce(1005);
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(worker.status().phase).toBe("error");
    expect(f.checkpoint("a")).toBeUndefined();
    const successful = f.checkpoint("b");
    f.client.importHistoryMsgs.mockClear();
    f.catalog.listForHistorySync.mockClear();
    await vi.advanceTimersByTimeAsync(70_000);
    expect(f.catalog.listForHistorySync).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).not.toHaveBeenCalled();
    expect(f.checkpoint("a")).toBeUndefined();
    expect(f.checkpoint("b")).toEqual(successful);
    f.heartbeat();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [message("a")]);
    expect(f.checkpoint("a")?.lastSyncTime).toBe(80_999);
    expect(f.checkpoint("b")).toEqual(successful);
  });

  it("does not commit x on a failed later batch and retries with the same client ids", async () => {
    const f = fixture();
    f.setSessions([session("a")]);
    const messages = Array.from({ length: 41 }, (_, i) => message("m" + String(i), i + 1));
    f.snapshots.set("a", snapshot(messages));
    f.client.importHistoryMsgs.mockResolvedValueOnce(0).mockResolvedValueOnce(1005);
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.importHistoryMsgs.mock.calls.map(([, batch]) => batch.length)).toEqual([40, 1]);
    expect(worker.status()).toMatchObject({ phase: "error", completed: 0, total: 1 });
    expect(f.checkpoint()).toBeUndefined();
    const first = f.client.importHistoryMsgs.mock.calls.map(([, batch]) => batch.map((m) => m.client_id));
    vi.setSystemTime(3_000);
    await worker.tick();
    expect(f.client.importHistoryMsgs.mock.calls.slice(2).map(([, batch]) => batch.map((m) => m.client_id))).toEqual(first);
    expect(f.checkpoint()?.lastSyncTime).toBe(2_999);
  });

  it("commits successful sessions immediately and retries only the failed session", async () => {
    const f = fixture();
    f.client.importHistoryMsgs.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error("network unavailable"));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(worker.status()).toMatchObject({ phase: "error", completed: 1, total: 2 });
    expect(f.checkpoint("a")).toEqual(checkpoint(999));
    expect(f.checkpoint("b")).toBeUndefined();
    expect(f.save).toHaveBeenCalledOnce();
    f.client.importHistoryMsgs.mockClear();
    f.exporter.snapshot.mockClear();
    vi.setSystemTime(3_000);
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-b", [message("b")]);
    expect(f.exporter.snapshot).toHaveBeenCalledExactlyOnceWith("b");
    expect(f.checkpoint("a")?.lastSyncTime).toBe(999);
    expect(f.checkpoint("b")?.lastSyncTime).toBe(2_999);
  });

  it("uses each session's own x to filter the same message timestamps", async () => {
    const f = fixture({ a: checkpoint(500), b: checkpoint(100) });
    const messages = [message("early", 200), message("late", 800)];
    for (const id of ["a", "b"]) {
      f.mappings.set(id, { enabled: true, sessionId: "protocol-" + id });
      f.snapshots.set(id, snapshot(messages, [], 800));
    }
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledWith("protocol-a", [message("late", 800)]);
    expect(f.client.importHistoryMsgs).toHaveBeenCalledWith("protocol-b", messages);
    expect(worker.status("a").lastSyncTime).toBe(999);
    expect(worker.status()).not.toHaveProperty("lastSyncTime");
  });

  it("retries an incremental failure without rescanning or advancing a successful peer", async () => {
    const f = fixture({ a: checkpoint(), b: checkpoint() });
    for (const id of ["a", "b"]) f.mappings.set(id, { enabled: true, sessionId: "protocol-" + id });
    const worker = f.create();
    worker.start();
    await worker.tick();
    f.setSessions([session("a", 1_500), session("b", 1_500)]);
    f.snapshots.set("a", snapshot([message("a-new", 1_500)], [], 1_500));
    f.snapshots.set("b", snapshot([message("b-new", 1_500)], [], 1_500));
    f.client.importHistoryMsgs.mockResolvedValueOnce(0).mockResolvedValueOnce(1005);
    vi.setSystemTime(2_000);
    await worker.tick();
    expect(f.checkpoint("a")?.lastSyncTime).toBe(1_999);
    expect(f.checkpoint("b")?.lastSyncTime).toBe(999);
    f.client.importHistoryMsgs.mockClear();
    f.exporter.snapshot.mockClear();
    vi.setSystemTime(3_000);
    await worker.tick();
    expect(f.exporter.snapshot).toHaveBeenCalledExactlyOnceWith("b");
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-b", [message("b-new", 1_500)]);
    expect(f.checkpoint("a")?.lastSyncTime).toBe(1_999);
    expect(f.checkpoint("b")?.lastSyncTime).toBe(2_999);
  });

  it("keeps a successful session durable across restart while retrying a failed initial upload", async () => {
    const f = fixture();
    f.client.importHistoryMsgs.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error("network unavailable"));
    const first = f.create();
    first.start();
    await first.tick();
    await first.stop();
    expect(f.checkpoint("a")).toEqual(checkpoint(999));
    expect(f.checkpoint("b")).toBeUndefined();
    f.client.importHistoryMsgs.mockClear();
    f.client.enableSessionId.mockClear();
    vi.setSystemTime(3_000);
    const restarted = f.create();
    restarted.start();
    await restarted.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-b", [message("b")]);
    expect(f.checkpoint("b")).toEqual(checkpoint(2_999));
  });

  it("retries only the session whose checkpoint write failed", async () => {
    const f = fixture();
    f.save.mockRejectedValueOnce(new Error("storage unavailable"));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(worker.status()).toMatchObject({ phase: "error", completed: 1, total: 2 });
    expect(f.checkpoint("a")).toBeUndefined();
    expect(f.checkpoint("b")).toEqual(checkpoint(999));
    f.client.importHistoryMsgs.mockClear();
    f.exporter.snapshot.mockClear();
    vi.setSystemTime(3_000);
    await worker.tick();
    expect(f.exporter.snapshot).toHaveBeenCalledExactlyOnceWith("a");
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [message("a")]);
    expect(f.checkpoint("a")).toEqual(checkpoint(2_999));
    expect(f.checkpoint("b")).toEqual(checkpoint(999));
  });

  it("continues queued sessions even when more than fifteen sessions fail", async () => {
    const f = fixture();
    const ids = Array.from({ length: 18 }, (_, index) => "session-" + String(index));
    f.setSessions(ids.map((id) => session(id)));
    for (const id of ids) f.snapshots.set(id, snapshot([message(id)]));
    f.client.importHistoryMsgs.mockImplementation(async (id) => id === "protocol-session-17" ? 0 : 1005);
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(18);
    expect(worker.status()).toMatchObject({ phase: "error", completed: 1, total: 18 });
    expect(f.checkpoint("session-17")).toEqual(checkpoint(999));
    for (const id of ids.slice(0, 17)) expect(f.checkpoint(id)).toBeUndefined();
    f.client.importHistoryMsgs.mockClear();
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(17);
    expect(f.client.importHistoryMsgs.mock.calls.every(([id]) => id !== "protocol-session-17")).toBe(true);
  });

  it("fully uploads a newly enabled session even when an existing session has a much newer x", async () => {
    const f = fixture({ a: checkpoint(900) });
    for (const id of ["a", "b"]) f.mappings.set(id, { enabled: true, sessionId: "protocol-" + id });
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-b", [message("b", 100)]);
    expect(f.checkpoint("b")).toEqual(checkpoint(999));
  });

  it("waits for other concurrent uploads after a failure before allowing the next pass", async () => {
    const f = fixture();
    f.heartbeat();
    const upload = gate();
    f.client.importHistoryMsgs.mockRejectedValueOnce(new Error("network unavailable"))
      .mockImplementationOnce(async () => { await upload.promise; return 0; });
    const worker = f.create();
    worker.start();
    const work = worker.tick();
    let finished = false;
    void work.then(() => { finished = true; });
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(2));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(finished).toBe(false);
    expect(f.catalog.listForHistorySync).toHaveBeenCalledOnce();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(2);
    expect(f.save).not.toHaveBeenCalled();
    upload.release();
    await work;
    expect(worker.status()).toMatchObject({ phase: "error", completed: 1, total: 2 });
    expect(f.checkpoint("a")).toBeUndefined();
    expect(f.checkpoint("b")).toEqual(checkpoint(999));
    const nextWatermark = Date.now() - 1;
    await worker.tick();
    expect(f.catalog.listForHistorySync).toHaveBeenCalledTimes(2);
    expect(f.checkpoint()?.lastSyncTime).toBe(nextWatermark);
    expect(f.checkpoint("b")?.lastSyncTime).toBe(999);
    expect(f.client.importHistoryMsgs.mock.calls.filter(([id]) => id === "protocol-b")).toHaveLength(1);
  });

  it("preserves a manual disable while retrying a failed initial synchronization", async () => {
    const f = fixture();
    f.client.importHistoryMsgs.mockRejectedValueOnce(new Error("network unavailable"));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.checkpoint()).toBeUndefined();
    f.mappings.get("a")!.enabled = false;
    f.client.enableSessionId.mockClear();
    f.client.importHistoryMsgs.mockClear();
    await worker.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    expect(f.mappings.get("a")?.enabled).toBe(false);
    expect(f.client.importHistoryMsgs).not.toHaveBeenCalled();
    expect(f.checkpoint("a")).toBeUndefined();
    expect(f.checkpoint("b")?.lastSyncTime).toBe(999);
  });

  it("preserves a manual disable after restart even if no initial upload succeeded", async () => {
    const f = fixture();
    f.setSessions([session("a")]);
    f.client.importHistoryMsgs.mockRejectedValueOnce(new Error("network unavailable"));
    const first = f.create();
    first.start();
    await first.tick();
    await first.stop();
    expect(f.checkpoint()).toBeUndefined();
    f.mappings.get("a")!.enabled = false;
    f.client.enableSessionId.mockClear();
    f.client.importHistoryMsgs.mockClear();
    const restarted = f.create();
    restarted.start();
    await restarted.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).not.toHaveBeenCalled();
    expect(f.mappings.get("a")?.enabled).toBe(false);
  });

  it("preserves a deferred bot reply across restart even when its original timestamp and session y are older than x", async () => {
    const f = fixture();
    f.setSessions([session("a")]);
    f.snapshots.set("a", snapshot([message("user")], ["dsh:reply"], 200));
    const first = f.create();
    first.start();
    await first.tick();
    expect(f.checkpoint()).toEqual(checkpoint(999, ["dsh:reply"]));
    await first.stop();
    f.client.importHistoryMsgs.mockClear();
    const restarted = f.create();
    restarted.start();
    await restarted.tick();
    expect(f.client.importHistoryMsgs).not.toHaveBeenCalled();
    f.snapshots.set("a", snapshot([
      message("user"), { ...message("reply", 150), message_type: 2 },
    ], [], 200));
    vi.setSystemTime(3_000);
    await restarted.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith(
      "protocol-a", [{ ...message("reply", 150), message_type: 2 }],
    );
    expect(f.checkpoint()?.pendingReplies).toEqual([]);
  });

  it("reconciles messages produced while the host was stopped even if DSH's last-prompt y is old", async () => {
    const f = fixture({ a: checkpoint() });
    f.setSessions([session("a", 100)]);
    f.mappings.set("a", { enabled: true, sessionId: "protocol-a" });
    f.snapshots.set("a", snapshot([message("offline-reply", 800)], [], 800));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [message("offline-reply", 800)]);
    f.exporter.snapshot.mockClear();
    vi.setSystemTime(2_000);
    await worker.tick();
    expect(f.exporter.snapshot).not.toHaveBeenCalled();
  });

  it("finishes a deferred scoped reply using its session checkpoint", async () => {
    const clientId = "dsh:0123456789abcdef0123456789abcdef:reply";
    const f = fixture({ a: checkpoint(500, [clientId]) });
    f.setSessions([session("a")]);
    f.mappings.set("a", { enabled: true, sessionId: "protocol-a" });
    const reply = { ...message("reply", 100), client_id: clientId, message_type: 2 };
    f.snapshots.set("a", snapshot([reply]));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [reply]);
    expect(f.checkpoint()).toEqual(checkpoint(999));
  });

  it("only uploads enabled sessions during incremental sync without enabling disabled or unmapped sessions", async () => {
    const f = fixture({ a: checkpoint(), b: checkpoint() });
    f.setSessions([
      session("a", 800), session("b", 800), session("unmapped", 800), { ...session("archived"), archived: true },
      { ...session("child"), origin: "subagent" },
    ]);
    f.mappings.set("a", { enabled: true, sessionId: "protocol-a" });
    f.mappings.set("b", { enabled: false, sessionId: "kept-protocol-b" });
    f.snapshots.set("a", snapshot([message("a", 800)], [], 800));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("protocol-a", [message("a", 800)]);
    expect(f.mappings.get("b")).toEqual({ enabled: false, sessionId: "kept-protocol-b" });
    expect(f.mappings.has("unmapped")).toBe(false);
  });

  it("lets mini-program create_session assign its supplied protocol id before automatic sync", async () => {
    const f = fixture();
    f.setSessions([session("a")]);
    f.blocked.add("a");
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    f.mappings.set("a", { enabled: true, sessionId: "mini-supplied-id" });
    f.blocked.delete("a");
    f.setSessions([session("a", 1_500)]);
    f.snapshots.set("a", snapshot([message("a", 1_500)], [], 1_500));
    vi.setSystemTime(2_000);
    await worker.tick();
    expect(f.client.enableSessionId).not.toHaveBeenCalled();
    expect(f.mappings.get("a")?.sessionId).toBe("mini-supplied-id");
    expect(f.client.importHistoryMsgs).toHaveBeenCalledExactlyOnceWith("mini-supplied-id", [message("a", 1_500)]);
  });

  it("does not advance x when session metadata cannot be read", async () => {
    const f = fixture({ a: checkpoint(), b: checkpoint() });
    f.mappings.set("a", { enabled: true, sessionId: "protocol-a" });
    f.mappings.set("b", { enabled: true, sessionId: "protocol-b" });
    f.catalog.listForHistorySync.mockRejectedValueOnce(new Error("index unavailable"));
    const worker = f.create();
    worker.start();
    await worker.tick();
    expect(f.checkpoint()?.lastSyncTime).toBe(500);
    expect(f.save).not.toHaveBeenCalled();
    expect(worker.status()).toMatchObject({ phase: "error" });
    await worker.tick();
    expect(f.checkpoint()?.lastSyncTime).toBe(999);
  });

  it("drains fifteen concurrent uploads on shutdown without starting queued sessions or checkpoint writes", async () => {
    const f = fixture();
    f.heartbeat();
    const ids = Array.from({ length: 17 }, (_, i) => "session-" + String(i));
    f.setSessions(ids.map((id) => session(id)));
    for (const id of ids) f.snapshots.set(id, snapshot([message(id)]));
    const upload = gate();
    f.client.importHistoryMsgs.mockImplementation(async () => { await upload.promise; return 0; });
    const worker = f.create();
    worker.start();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(15));
    const stopped = worker.stop();
    upload.release();
    await stopped;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.client.importHistoryMsgs).toHaveBeenCalledTimes(15);
    expect(f.exporter.snapshot).toHaveBeenCalledTimes(15);
    expect(f.save).not.toHaveBeenCalled();
  });

  it("does not commit a retired binding's in-flight pass", async () => {
    const f = fixture();
    f.setSessions([session("a")]);
    const upload = gate();
    f.client.importHistoryMsgs.mockImplementationOnce(async () => { await upload.promise; return 0; });
    const worker = f.create();
    worker.start();
    await vi.waitFor(() => expect(f.client.importHistoryMsgs).toHaveBeenCalledOnce());
    f.retire();
    upload.release();
    await worker.tick();
    expect(f.save).not.toHaveBeenCalled();
    expect(f.client.importHistoryMsgs).toHaveBeenCalledOnce();
  });
});
