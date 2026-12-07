import { splitHistoryBatches, type HermitKitClient } from "@hermitkit/hermitkit-channel-sdk";
import type { BindingStore } from "./binding-store.js";
import type { HistoryExporter } from "./history-exporter.js";
import type { SessionCatalog } from "./session-catalog.js";
import type { HermitKitBinding, HermitKitHistorySyncStatus, HistorySyncCheckpoint } from "./types.js";

export const HISTORY_SYNC_INTERVAL_MS = 10_000;
export const HISTORY_SYNC_CONCURRENCY = 15;
const HISTORY_SYNC_HEARTBEAT_TIMEOUT_MS = 60_000;

interface HistorySyncOptions {
  readonly binding: HermitKitBinding;
  readonly bindings: Pick<BindingStore, "hasHistorySync" | "getHistorySync" | "initializeHistorySync" | "saveHistorySync">;
  readonly client: Pick<HermitKitClient, "getSessionId" | "enableSessionId" | "importHistoryMsgs" | "lastSyncHeartbeatAt">;
  readonly catalog: Pick<SessionCatalog, "listForHistorySync" | "recordActivity">;
  readonly exporter: Pick<HistoryExporter, "snapshot">;
  readonly isCurrent: () => boolean;
  /** A mini-program create_session must bind its caller-supplied id first. */
  readonly canSyncSession: (localSessionId: string) => boolean;
  readonly onError: (error: unknown) => void;
}

/** Each session commits its own watermark after all of its batches succeed. */
export class HistorySynchronizer {
  private active = false;
  private timer?: ReturnType<typeof setInterval>;
  private task?: Promise<void>;
  // Reconcile once after restart even when DSH's user-prompt timestamp is old.
  private readonly reconciled = new Set<string>();
  private readonly initiallyEnabled = new Set<string>();
  private progress: HermitKitHistorySyncStatus;

  constructor(private readonly options: HistorySyncOptions) {
    this.progress = {
      phase: options.bindings.hasHistorySync() ? "idle" : "initial",
      completed: 0,
      total: 0,
    };
  }

  status(localSessionId?: string): HermitKitHistorySyncStatus {
    const checkpoint = localSessionId === undefined ? undefined : this.options.bindings.getHistorySync(localSessionId);
    return { ...this.progress, ...(checkpoint === undefined ? {} : { lastSyncTime: checkpoint.lastSyncTime }) };
  }

  start(): void {
    if (this.active) return;
    this.active = true;
    this.timer = setInterval(() => {
      const heartbeat = this.options.client.lastSyncHeartbeatAt;
      if (heartbeat === undefined) return;
      const heartbeatAge = Date.now() - heartbeat;
      if (heartbeatAge > HISTORY_SYNC_HEARTBEAT_TIMEOUT_MS) return;
      void this.tick();
    }, HISTORY_SYNC_INTERVAL_MS);
    this.timer.unref?.();
    void this.tick();
  }

  /** Coalesce timer ticks while a slow export or upload is still running. */
  tick(): Promise<void> {
    if (!this.current()) return Promise.resolve();
    if (this.task !== undefined) return this.task;
    const task = this.sync().catch((error: unknown) => {
      if (!this.current()) return;
      this.progress = { ...this.progress, phase: "error", error: error instanceof Error ? error.message : String(error) };
      this.options.onError(error);
    }).finally(() => {
      if (this.task === task) this.task = undefined;
    });
    this.task = task;
    return task;
  }

  async stop(): Promise<void> {
    this.active = false;
    clearInterval(this.timer);
    await this.task;
  }

  private current(): boolean {
    return this.active && this.options.isCurrent();
  }

  private async sync(): Promise<void> {
    const { bindings, binding, client, catalog, exporter } = this.options;
    const initial = !bindings.hasHistorySync();
    // Only claim timestamps strictly before this scan starts. Events created
    // later in the same millisecond still belong to the next pass.
    const scanTime = Date.now() - 1;
    this.progress = { phase: initial ? "initial" : "incremental", completed: 0, total: 0 };
    const sessions = await catalog.listForHistorySync();
    if (!this.current()) return;
    const visible = sessions.filter((session) => !session.archived && session.origin !== "subagent");
    this.progress = { ...this.progress, total: visible.length };
    let waitingForBinding = 0;
    const selected: { id: string; checkpoint?: HistorySyncCheckpoint }[] = [];
    for (const session of visible) {
      if (!this.current()) return;
      if (!this.options.canSyncSession(session.id)) {
        waitingForBinding += 1;
        continue;
      }
      if (initial && !this.initiallyEnabled.has(session.id)) {
        await client.enableSessionId(session.id);
        this.initiallyEnabled.add(session.id);
      }
      if (!this.current()) return;
      if (!client.getSessionId(session.id)) continue;
      const checkpoint = bindings.getHistorySync(session.id);
      if (checkpoint === undefined || !this.reconciled.has(session.id)
        || session.updateTime > checkpoint.lastSyncTime || checkpoint.pendingReplies.length > 0) {
        selected.push({ id: session.id, checkpoint });
      }
    }
    // Persist initial enablement separately from upload success. A restart or a
    // failed upload must not turn a manually disabled session back on.
    if (initial && !(await bindings.initializeHistorySync(binding))) return;
    if (!this.current()) return;
    this.progress = {
      phase: initial || selected.some((session) => session.checkpoint === undefined) ? "initial" : "incremental",
      completed: 0,
      total: selected.length + waitingForBinding,
    };
    const failures: unknown[] = [];
    let nextSession = 0;
    const runWorker = async (): Promise<void> => {
      while (this.current()) {
        const session = selected[nextSession++];
        if (session === undefined) return;
        try {
          const since = session.checkpoint?.lastSyncTime ?? 0;
          const through = Math.max(since, scanTime);
          const snapshot = await exporter.snapshot(session.id);
          if (!this.current()) return;
          catalog.recordActivity(session.id, snapshot.updateTime);
          const pending = new Set(session.checkpoint?.pendingReplies ?? []);
          const messages = snapshot.messages
            .filter((message) => session.checkpoint === undefined || pending.has(message.client_id)
              || (message.create_time_ms > since && message.create_time_ms <= through))
            .sort((left, right) => left.create_time_ms - right.create_time_ms
              || (left.client_id < right.client_id ? -1 : left.client_id > right.client_id ? 1 : 0));
          for (const batch of splitHistoryBatches(messages)) {
            if (!this.current()) return;
            const sessionId = client.getSessionId(session.id);
            // A session disabled during an upload is retried after it is enabled.
            if (!sessionId) throw new Error("同步期间会话已停用。");
            const errcode = await client.importHistoryMsgs(sessionId, batch);
            if (!this.current()) return;
            if (errcode !== 0) throw new Error(`同步会话 ${session.id} 失败（${String(errcode)}）。`);
          }
          if (!this.current()) return;
          if (!client.getSessionId(session.id)) throw new Error("同步期间会话已停用。");
          if (!(await bindings.saveHistorySync(binding, session.id, {
            lastSyncTime: through, pendingReplies: [...snapshot.pendingClientIds],
          }))) return;
          if (!this.current()) return;
          this.reconciled.add(session.id);
          this.progress = { ...this.progress, completed: this.progress.completed + 1 };
        } catch (error) {
          // Keep this session's checkpoint and continue draining the queue.
          failures.push(error);
        }
      }
    };
    // Drain every worker on failure so retries and shutdown cannot overlap
    // uploads left over from this pass. Batches within one session stay ordered.
    const results = await Promise.allSettled(Array.from(
      { length: Math.min(HISTORY_SYNC_CONCURRENCY, selected.length) }, () => runWorker(),
    ));
    if (!this.current()) return;
    for (const result of results) if (result.status === "rejected") failures.push(result.reason);
    if (failures.length > 0) throw failures[0];
    if (waitingForBinding > 0) return;
    this.progress = { phase: "idle", completed: selected.length, total: selected.length };
  }
}
