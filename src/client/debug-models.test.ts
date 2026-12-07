import { describe, expect, it } from "vitest";
import { readDebugModelSnapshot } from "./debug-models.js";

const full = {
  action: "list_session_resp", ret: 0, digest: "full",
  sessions: [
    { sessionid: "unknown", desc: "Unknown", model: null, reasoning_level: null },
    { sessionid: "historical", desc: "Historical", model: "old/model", reasoning_level: "old-level" },
  ],
  model_info: { models: [{ id: "provider/model", name: "Model", reasoning_levels: ["high"], default_reasoning_level: "high" }] },
};

describe("debug model catalog snapshots", () => {
  it("retains unknown and historical session selections independently of available choices", () => {
    const snapshot = readDebugModelSnapshot(full, undefined)!;
    expect(snapshot.sessions).toEqual(full.sessions);
    expect(snapshot.modelInfo).toEqual(full.model_info);
  });

  it("keeps the previous catalog when an unchanged digest or failed list returns no capabilities", () => {
    const previous = readDebugModelSnapshot(full, undefined)!;
    expect(readDebugModelSnapshot({ action: "list_session_resp", ret: 0, digest: "full", sessions: [], workspaces: [] }, "full", previous)).toBe(previous);
    expect(readDebugModelSnapshot({ action: "list_session_resp", ret: 1099 }, undefined, previous)).toBe(previous);
  });

  it("does not reuse a different snapshot when the user manually submits another digest", () => {
    const previous = readDebugModelSnapshot(full, undefined)!;
    expect(readDebugModelSnapshot({ action: "list_session_resp", ret: 0, digest: "other", sessions: [], workspaces: [] }, "other", previous)).toBeUndefined();
  });

  it("clears old choices for legacy full snapshots and preserves an explicitly empty catalog", () => {
    const previous = readDebugModelSnapshot(full, undefined)!;
    expect(readDebugModelSnapshot({ action: "list_session_resp", ret: 0, sessions: [] }, undefined, previous)?.modelInfo).toBeNull();
    expect(readDebugModelSnapshot({ action: "list_session_resp", ret: 0, sessions: [], model_info: { models: [] } }, undefined, previous)?.modelInfo).toEqual({ models: [] });
  });
});
