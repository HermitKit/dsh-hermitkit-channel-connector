import type { Context } from "@deepseek-ai/cordis";
import type { ApprovalOutcome } from "@deepseek-ai/dsh-user-approval";
import { describe, expect, it, vi } from "vitest";
import { ForwardingApprovalGate } from "./approval-gate.js";

type ApprovalListener = (
  request: { readonly agent: { readonly session: { readonly id: string } } },
  next: () => Promise<ApprovalOutcome>,
) => Promise<ApprovalOutcome>;

function setup(): { gate: ForwardingApprovalGate; listener: ApprovalListener } {
  let listener: ApprovalListener | undefined;
  const ctx = {
    on(event: string, callback: ApprovalListener): () => void {
      if (event === "approval/request") listener = callback;
      return () => undefined;
    },
  } as unknown as Context;
  const gate = new ForwardingApprovalGate(ctx);
  if (listener === undefined) throw new Error("approval listener was not registered");
  return { gate, listener };
}

function request(sessionId: string): { readonly agent: { readonly session: { readonly id: string } } } {
  return { agent: { session: { id: sessionId } } };
}

describe("ForwardingApprovalGate", () => {
  it("returns unavailable only for an active forwarded session", async () => {
    const { gate, listener } = setup();
    const next = vi.fn(async (): Promise<ApprovalOutcome> => "allowed-once");

    await expect(listener(request("session-1"), next)).resolves.toBe("allowed-once");
    gate.begin("session-1");
    await expect(listener(request("session-1"), next)).resolves.toBe("unavailable");
    await expect(listener(request("session-2"), next)).resolves.toBe("allowed-once");
    expect(next).toHaveBeenCalledTimes(2);

    gate.end("session-1");
    await expect(listener(request("session-1"), next)).resolves.toBe("allowed-once");
    gate.dispose();
  });

  it("keeps the gate active until concurrent forwarding turns finish", async () => {
    const { gate, listener } = setup();
    const next = vi.fn(async (): Promise<ApprovalOutcome> => "allowed-once");

    gate.begin("session-1");
    gate.begin("session-1");
    gate.end("session-1");
    await expect(listener(request("session-1"), next)).resolves.toBe("unavailable");
    gate.end("session-1");
    await expect(listener(request("session-1"), next)).resolves.toBe("allowed-once");
    gate.dispose();
  });
});
