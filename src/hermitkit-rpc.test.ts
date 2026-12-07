import type { Context } from "@deepseek-ai/cordis";
import type { ConnectionFetchRoute } from "@deepseek-ai/dsh-client-connection";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BindingStore } from "./binding-store.js";
import { installHermitKitRpc } from "./hermitkit-rpc.js";
import { LoginManager } from "./login-manager.js";
import type { RuntimeManager } from "./runtime-manager.js";
import type { SessionCatalog } from "./session-catalog.js";
import type { HermitKitBinding } from "./types.js";

const createClient = vi.hoisted(() => vi.fn());
vi.mock("@hermitkit/hermitkit-channel-sdk", async (load) => ({
  ...await load<typeof import("@hermitkit/hermitkit-channel-sdk")>(),
  createHermitKitClient: createClient,
}));
afterEach(() => { createClient.mockReset(); });

function fixture() {
  let binding: HermitKitBinding | undefined = { accountId: "bot", userId: "user", boundAt: 1 };
  const logout = vi.fn(async () => {});
  createClient.mockReturnValue({ logout });
  const unbind = vi.fn(async () => { binding = undefined; });
  const reconcile = vi.fn(async () => {});
  const login = new LoginManager(
    { get: () => binding, unbind } as unknown as BindingStore,
    { baseUrl: "https://message.test", appBaseUrl: "https://app.test", botAgent: "DSH/test", loginTimeoutMs: 1_000 },
    reconcile, () => binding ? { ...binding, phase: "online" } : { phase: "idle" }, vi.fn(),
  );
  let route!: ConnectionFetchRoute;
  const ctx = { connection: { fetch: { register(value: ConnectionFetchRoute) { route = value; return async () => {}; } } } } as unknown as Context;
  installHermitKitRpc(ctx, {} as SessionCatalog, login, {} as RuntimeManager);
  const call = async (endpoint: string, payload: unknown = {}) => {
    const response = await route.fetch(new Request("http://localhost/api/hermitkit", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "client-request", rpcId: "unbind-test", method: "hermitkit", payload: { endpoint, payload } }),
    }));
    return response.json() as Promise<{ result: { ok: boolean; value?: unknown; error?: { message: string; details: object } } }>;
  };
  return { login, logout, unbind, reconcile, call };
}

it("disables the history debug RPC until debugging is enabled", async () => {
  const f = fixture();
  try {
    expect(await f.call("debug_sync_history", { sessionId: "session-1", dryRun: true })).toMatchObject({
      result: { ok: false, error: { message: "调试功能未启用。" } },
    });
  } finally {
    await f.login.dispose();
  }
});

describe("unbind browser RPC", () => {
  it("identifies a failed server notification and retains the binding for cancel or retry", async () => {
    const f = fixture();
    try {
      f.logout.mockRejectedValueOnce(new Error("logout failed: errcode=1001"));
      expect(await f.call("unbind")).toMatchObject({ result: { ok: false, error: {
        message: "logout failed: errcode=1001", details: { reason: "logout_notification_failed" },
      } } });
      expect(f.login.status()).toMatchObject({ phase: "online", accountId: "bot" });
      expect(f.unbind).not.toHaveBeenCalled();
      expect(f.reconcile).not.toHaveBeenCalled();
      expect(await f.call("unbind")).toEqual({ type: "server-response", rpcId: "unbind-test", result: { ok: true, value: { phase: "idle" } } });
      expect(f.logout).toHaveBeenCalledTimes(2);
      expect(f.unbind).toHaveBeenCalledOnce();
      expect(f.reconcile).toHaveBeenCalledOnce();
    } finally { await f.login.dispose(); }
  });

  it("forces local unbinding after a failed notification without retrying the server", async () => {
    const f = fixture();
    try {
      f.logout.mockRejectedValueOnce(new Error("network unavailable"));
      expect((await f.call("unbind")).result.ok).toBe(false);
      expect(await f.call("force_unbind")).toMatchObject({ result: { ok: true, value: { phase: "idle" } } });
      expect(f.logout).toHaveBeenCalledOnce();
      expect(f.unbind).toHaveBeenCalledOnce();
      expect(f.reconcile).toHaveBeenCalledOnce();
    } finally { await f.login.dispose(); }
  });

  it("can clear a stale local binding without constructing an SDK client", async () => {
    const f = fixture();
    try {
      expect((await f.call("force_unbind")).result.ok).toBe(true);
      expect(createClient).not.toHaveBeenCalled();
      expect(f.reconcile).toHaveBeenCalledOnce();
    } finally { await f.login.dispose(); }
  });

  it("does not misreport local persistence errors as remote notification failures", async () => {
    const f = fixture();
    try {
      f.unbind.mockRejectedValueOnce(new Error("local storage unavailable"));
      expect(await f.call("unbind")).toMatchObject({ result: { ok: false, error: {
        message: "local storage unavailable", details: {},
      } } });
      expect(f.login.status()).toMatchObject({ accountId: "bot" });
      expect(f.reconcile).not.toHaveBeenCalled();
    } finally { await f.login.dispose(); }
  });

  it("rejects malformed force requests before changing the binding", async () => {
    const f = fixture();
    try {
      expect((await f.call("force_unbind", { force: true })).result.ok).toBe(false);
      expect(f.unbind).not.toHaveBeenCalled();
      expect(createClient).not.toHaveBeenCalled();
    } finally { await f.login.dispose(); }
  });
});
