import { describe, expect, it } from "vitest";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import { readableWorkspace } from "./session-catalog.js";
import { SessionCatalog } from "./session-catalog.js";

describe("session metadata", () => {
  it("provides a readable label when cwd is absent", () => {
    expect(readableWorkspace(undefined)).toBe("未指定工作区");
  });
});

describe("session visibility", () => {
  it("does not list archived sessions", async () => {
    const active = SessionId("active-session");
    const archived = SessionId("archived-session");
    const ctx = {
      workspaceRegistry: { archivedSessionIds: [archived] },
      sessionQuery: {
        listSessions: async () => [
          { header: { id: active, origin: "user", cwd: "/work/active", createdAt: 1 }, live: false, persisted: true },
          { header: { id: archived, origin: "user", cwd: "/work/archived", createdAt: 2 }, live: false, persisted: true },
        ],
        readTitleSnapshots: async () => [],
        listEvents: async () => {
          throw new Error("SessionCatalog.list must not call listEvents");
        },
      },
      sessionController: {
        list: async () => ({
          items: [
            { sessionId: active, updatedAt: 101, running: false, blank: false, projections: { values: {
              modelSelection: { lastUsed: { provider: "old", model: "old-model" }, next: { provider: "new", model: "new-model", reasoningEffort: "high" } },
            } } },
            { sessionId: archived, updatedAt: 202, running: false, blank: false },
          ],
        }),
      },
    } as unknown as Context;

    const catalog = new SessionCatalog(ctx);
    await expect(catalog.list()).resolves.toMatchObject([{
      id: "active-session",
      title: "",
      blank: false,
      archived: false,
      origin: "user",
      updateTime: 101,
      modelSelection: { provider: "new", model: "new-model", reasoningEffort: "high" },
    }]);
    await expect(catalog.has("archived-session")).resolves.toBe(false);
  });

  it("projects workspace metadata and keeps local session ids for the SDK adapter", () => {
    const ctx = {
      workspaceRegistry: {
        archivedSessionIds: [],
        list: () => [{
          id: "workspace-1",
          title: "project-a",
          path: "/work/project-a",
          createdAt: "2026-09-25T00:00:00.000Z",
          updatedAt: "2026-09-25T00:00:00.000Z",
          sessionIds: [SessionId("local-a")],
        }],
      },
      sessionQuery: {
        listSessions: async () => [],
        readTitleSnapshots: async () => [],
      },
    } as unknown as Context;

    const catalog = new SessionCatalog(ctx);
    expect(catalog.listWorkspaces()).toEqual([{
      id: "workspace-1",
      title: "project-a",
      path: "/work/project-a",
      createdAt: Date.parse("2026-09-25T00:00:00.000Z"),
      sessionIds: ["local-a"],
    }]);
  });

  it("includes agent activity even when the indexed list only has the old user-prompt timestamp", async () => {
    const id = SessionId("agent-active");
    const ctx = {
      workspaceRegistry: { archivedSessionIds: [] },
      sessionQuery: {
        listSessions: async () => [{ header: { id, createdAt: 1, origin: "user" }, live: true, persisted: true }],
        readTitleSnapshots: async () => [],
      },
      sessionController: { list: async () => ({ items: [{ sessionId: id, updatedAt: 100 }] }) },
    } as unknown as Context;
    const catalog = new SessionCatalog(ctx);
    catalog.recordActivity(String(id), 1_200);
    catalog.recordActivity(String(id), 900);
    await expect(catalog.listForHistorySync()).resolves.toMatchObject([{ id, updateTime: 1_200 }]);
  });

  it("fails synchronization instead of silently using creation times when the metadata service fails", async () => {
    const ctx = {
      workspaceRegistry: { archivedSessionIds: [] },
      sessionQuery: { listSessions: async () => [], readTitleSnapshots: async () => [] },
      sessionController: { list: async () => { throw new Error("metadata unavailable"); } },
    } as unknown as Context;
    const catalog = new SessionCatalog(ctx);
    await expect(catalog.listForHistorySync()).rejects.toThrow("metadata unavailable");
    await expect(catalog.list()).resolves.toEqual([]);
  });
});
