import path from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import type { ModelSelection } from "@deepseek-ai/dsh-api-session-controller";
import { SessionId } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-session-query";
import type {} from "@deepseek-ai/dsh-workspace";

export interface CatalogSession {
  readonly id: string;
  readonly title: string;
  /** DSH's authoritative session-list blank state, when available. */
  readonly blank?: boolean;
  readonly workspace: string;
  readonly workDir: string;
  readonly createdAt: number;
  readonly updateTime: number;
  readonly archived: boolean;
  readonly origin: string;
  readonly live: boolean;
  readonly persisted: boolean;
  readonly modelSelection?: ModelSelection | null;
}

export interface CatalogWorkspace {
  readonly id: string;
  readonly title: string;
  readonly path: string;
  readonly createdAt: number;
  /** DSH local session ids; the SDK maps these to protocol session ids. */
  readonly sessionIds: readonly string[];
}

/** Lists top-level user sessions and exposes DSH title/session-list metadata. */
export class SessionCatalog {
  private readonly activityTimes = new Map<string, number>();
  constructor(private readonly ctx: Context) {}

  async list(signal?: AbortSignal): Promise<readonly CatalogSession[]> {
    return this.listSessions(false, signal);
  }

  /** History sync must not advance its watermark on missing update metadata. */
  async listForHistorySync(signal?: AbortSignal): Promise<readonly CatalogSession[]> {
    return this.listSessions(true, signal);
  }

  /** DSH's indexed updatedAt only tracks user prompts; include agent events too. */
  recordActivity(sessionId: string, time: number): void {
    if (Number.isSafeInteger(time) && time >= 0) {
      this.activityTimes.set(sessionId, Math.max(this.activityTimes.get(sessionId) ?? 0, time));
    }
  }

  private async listSessions(strict: boolean, signal?: AbortSignal): Promise<readonly CatalogSession[]> {
    const archived = new Set(this.ctx.workspaceRegistry.archivedSessionIds);
    const records = (await this.ctx.sessionQuery.listSessions(signal))
      .filter((record) => record.header.origin !== "subagent" && !archived.has(record.header.id));
    const titles = await this.ctx.sessionQuery.readTitleSnapshots(
      records.map((record) => record.header.id),
      signal,
    );
    const titleById = new Map<string, string>();
    for (const result of titles) {
      if (result.status !== "fulfilled") continue;
      const title = result.value.title?.title.trim();
      if (title && title !== String(result.sessionId)) titleById.set(String(result.sessionId), title);
    }
    const sessionMetadata = await this.readIndexedSessionMetadata(strict, signal);
    return records.map((record) => {
      const id = String(record.header.id);
      const workDir = record.header.cwd?.trim() ?? "";
      const workspace = readableWorkspace(workDir);
      const metadata = sessionMetadata.get(id);
      return {
        id,
        title: metadata?.blank === true ? "" : (titleById.get(id) ?? ""),
        ...(metadata?.blank === undefined ? {} : { blank: metadata.blank }),
        ...(metadata?.modelSelection === undefined ? {} : { modelSelection: metadata.modelSelection }),
        workspace,
        workDir,
        createdAt: record.header.createdAt,
        updateTime: Math.max(metadata?.updateTime ?? record.header.createdAt, this.activityTimes.get(id) ?? 0),
        archived: archived.has(record.header.id),
        origin: typeof record.header.origin === "string" && record.header.origin.trim()
          ? record.header.origin
          : "user",
        live: record.live,
        persisted: record.persisted,
      };
    });
  }

  /**
   * Read the DSH session-list projection instead of replaying every event log
   * through listEvents(). The controller derives both updatedAt and blank from
   * persisted session-list metadata and keeps the cold-session path cheap.
   */
  private async readIndexedSessionMetadata(
    strict: boolean,
    signal?: AbortSignal,
  ): Promise<Map<string, { updateTime?: number; blank?: boolean; modelSelection?: ModelSelection | null }>> {
    const indexed = new Map<string, { updateTime?: number; blank?: boolean; modelSelection?: ModelSelection | null }>();
    try {
      const response = await this.ctx.sessionController.list({}, signal ?? new AbortController().signal);
      for (const summary of response.items) {
        const metadata: { updateTime?: number; blank?: boolean; modelSelection?: ModelSelection | null } = {};
        if (Number.isSafeInteger(summary.updatedAt) && summary.updatedAt >= 0) {
          metadata.updateTime = summary.updatedAt;
        }
        if (typeof summary.blank === "boolean") metadata.blank = summary.blank;
        const selection = summary.projections?.values.modelSelection;
        if (selection !== undefined) metadata.modelSelection = selection.next;
        if (metadata.updateTime !== undefined || metadata.blank !== undefined || metadata.modelSelection !== undefined) {
          indexed.set(String(summary.sessionId), metadata);
        }
      }
    } catch (error) {
      if (strict) throw error;
      // Metadata is advisory. Fall back to the session creation time and omit
      // blank in list() when the projection cannot be read.
    }
    return indexed;
  }

  /** Lists durable workspace records for the control response. */
  listWorkspaces(): readonly CatalogWorkspace[] {
    return this.ctx.workspaceRegistry.list().map((workspace) => {
      const createdAt = Date.parse(workspace.createdAt);
      return {
        id: String(workspace.id),
        title: workspace.title,
        path: workspace.path,
        createdAt: Number.isFinite(createdAt) ? createdAt : 0,
        sessionIds: workspace.sessionIds.map(String),
      };
    });
  }

  async has(sessionId: string, signal?: AbortSignal): Promise<boolean> {
    if (sessionId.trim() === "") return false;
    const id = SessionId(sessionId);
    if (this.ctx.workspaceRegistry.archivedSessionIds.includes(id)) return false;
    const records = await this.ctx.sessionQuery.listSessions(signal);
    return records.some((record) => record.header.origin !== "subagent" && record.header.id === id);
  }
}

/** Human-facing workspace label. */
export function readableWorkspace(cwd: string | undefined): string {
  const trimmed = cwd?.trim();
  if (!trimmed) return "未指定工作区";
  return path.basename(trimmed) || trimmed;
}
