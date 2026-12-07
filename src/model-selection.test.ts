import type { Context } from "@deepseek-ai/cordis";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import { describe, expect, it, vi } from "vitest";
import { creationModelSelection, getModelInfo, modelId, sessionModelSelection } from "./model-selection.js";

function context() {
  return {
    agentDefaultModel: { currentSelection: () => ({ provider: "one", model: "shared/model", reasoningEffort: ReasoningEffortId("high") }) },
    llm: {
      listProviders: () => [{ id: "one", name: "One" }, { id: "two", name: "Two" }],
      listModels: async () => [{ id: "shared/model", name: "Shared" }],
      resolveModelInfo: async (provider: string) => ({ provider, id: "shared/model", name: "Shared", reasoning: {
        efforts: (provider === "one" ? ["low", "high"] : ["standard", "ultra"]).map((id) => ({ id, name: id })),
        defaultEffort: provider === "one" ? "low" : "standard",
      } }),
    },
  } as unknown as Context;
}

describe("native DSH model selections", () => {
  it("keeps same-named models on different routes distinct and round-trips model IDs containing slashes", async () => {
    const ctx = context();
    const info = await getModelInfo(ctx);
    expect(info).toEqual({ defaultModel: "one/shared%2Fmodel", models: [
      { id: "one/shared%2Fmodel", name: "One / Shared", reasoningLevels: ["low", "high"], defaultReasoningLevel: "high" },
      { id: "two/shared%2Fmodel", name: "Two / Shared", reasoningLevels: ["standard", "ultra"], defaultReasoningLevel: "standard" },
    ] });
    expect(modelId("one/route", "x%y")).toBe("one%2Froute/x%25y");
    expect(await creationModelSelection(ctx, { model: info.models[1]!.id })).toEqual({ provider: "two", model: "shared/model", reasoningEffort: "standard" });
  });

  it("does not silently replace an unsupported effort or a missing model", async () => {
    const ctx = context();
    await expect(creationModelSelection(ctx, { model: "two/shared%2Fmodel", reasoningLevel: "high" })).rejects.toThrow("不支持思考等级");
    await expect(creationModelSelection(ctx, { model: "two/missing" })).rejects.toThrow("不支持模型");
    await expect(creationModelSelection(ctx, { model: "missing-route-and-model" })).rejects.toThrow("无效的模型 ID");
  });

  it("does not turn a catalog failure into an empty capabilities snapshot", async () => {
    const ctx = context();
    vi.spyOn(ctx.llm, "listModels").mockRejectedValue(new Error("catalog unavailable"));
    await expect(getModelInfo(ctx)).rejects.toThrow("catalog unavailable");
  });

  it("reads pending native changes before the previous request and does not report the global default for unknown sessions", () => {
    const ctx = context();
    let pending: { provider: string; model: string; reasoningEffort: string } | null = { provider: "two", model: "shared/model", reasoningEffort: "ultra" };
    Object.assign(ctx, { sessionProjections: { stateOf: () => ({ pending }) } });
    const session = { requestHeader: () => ({ config: { provider: "one", model: "old-model", reasoningEffort: "low" } }) } as unknown as Session;
    expect(sessionModelSelection(ctx, session)).toEqual({ provider: "two", model: "shared/model", reasoningEffort: "ultra" });
    pending = null;
    expect(sessionModelSelection(ctx, session)).toEqual({ provider: "one", model: "old-model", reasoningEffort: "low" });
    expect(sessionModelSelection(ctx, { requestHeader: () => undefined } as unknown as Session)).toBeUndefined();
  });
});
