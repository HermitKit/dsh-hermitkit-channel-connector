import { afterEach, describe, expect, it, vi } from "vitest";
import type { HermitKitQrWaitResult } from "@hermitkit/hermitkit-channel-sdk";
import type { BindingStore } from "./binding-store.js";
import { LoginManager } from "./login-manager.js";
import type { HermitKitBinding } from "./types.js";

const createClient = vi.hoisted(() => vi.fn());
vi.mock("@hermitkit/hermitkit-channel-sdk", async (load) => ({
  ...await load<typeof import("@hermitkit/hermitkit-channel-sdk")>(),
  createHermitKitClient: createClient,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function fixture() {
  const loginResult = deferred<HermitKitQrWaitResult>();
  const persisted = deferred<void>();
  const reconciled = deferred<void>();
  let binding: HermitKitBinding | undefined;
  let online = false;
  const bind = vi.fn(async (value: HermitKitBinding) => {
    await persisted.promise;
    binding = value;
  });
  const onBindingsChanged = vi.fn(async () => { await reconciled.promise; online = true; });
  const onError = vi.fn();
  const loginWithQrStart = vi.fn(async () => ({ qrcodeUrl: "https://example.invalid/hermitkit", sessionKey: "fixture-login" }));
  const logout = vi.fn(async () => {});
  const unbind = vi.fn(async () => { binding = undefined; online = false; });
  createClient.mockReturnValue({
    configured: true,
    accountId: "fixture-account",
    loginWithQrStart,
    loginWithQrWait: async () => loginResult.promise,
    logout,
  });
  const manager = new LoginManager(
    { bind, unbind, get: () => binding } as unknown as BindingStore,
    { baseUrl: "https://example.invalid", botAgent: "fixture", loginTimeoutMs: 480_000 },
    onBindingsChanged,
    () => binding === undefined ? { phase: "idle" } : { ...binding, phase: online ? "online" : "offline" },
    onError,
  );
  return { manager, loginResult, persisted, reconciled, bind, unbind, logout, onBindingsChanged, onError, loginWithQrStart };
}

const connected: HermitKitQrWaitResult = {
  connected: true, accountId: "fixture-account", userId: "fixture-user", message: "connected",
};

afterEach(() => { createClient.mockReset(); });

describe("binding confirmation", () => {
  it("uses a new binding timestamp even if two successful scans have the same clock time", async () => {
    const f = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      f.persisted.resolve(); f.reconciled.resolve();
      await f.manager.begin();
      f.loginResult.resolve(connected);
      await vi.waitFor(() => expect(f.manager.status().phase).toBe("online"));
      const first = f.bind.mock.calls[0]![0].boundAt;
      await f.manager.begin();
      await vi.waitFor(() => expect(f.bind).toHaveBeenCalledTimes(2));
      expect(f.bind.mock.calls[1]![0].boundAt).toBeGreaterThan(first);
    } finally { await f.manager.dispose(); clock.mockRestore(); }
  });
  it("dismisses the QR after persistence while runtime startup is still pending, and drains startup on disposal", async () => {
    const f = fixture();
    try {
      await expect(f.manager.begin()).resolves.toMatchObject({ phase: "qr" });
      expect(f.loginWithQrStart).toHaveBeenCalledExactlyOnceWith({ force: true, multisession: true, source: "dsh" });
      f.loginResult.resolve(connected);
      await vi.waitFor(() => expect(f.bind).toHaveBeenCalledOnce());
      expect(f.manager.status()).toMatchObject({ phase: "qr" });
      f.persisted.resolve();
      await vi.waitFor(() => expect(f.onBindingsChanged).toHaveBeenCalledOnce());
      expect(f.manager.status()).toMatchObject({ accountId: "fixture-account", userId: "fixture-user" });
      expect(f.manager.status()).not.toHaveProperty("qrImage");
      expect(f.manager.status()).not.toHaveProperty("qrUrl");
      let disposed = false;
      const stopping = f.manager.dispose().then(() => { disposed = true; });
      await Promise.resolve();
      expect(disposed).toBe(false);
      f.reconciled.resolve();
      await stopping;
    } finally {
      f.persisted.resolve();
      f.reconciled.resolve();
      await f.manager.dispose();
    }
  });

  it("keeps the persisted binding visible when runtime startup fails", async () => {
    const f = fixture();
    try {
      await f.manager.begin();
      f.loginResult.resolve(connected);
      f.persisted.resolve();
      await vi.waitFor(() => expect(f.onBindingsChanged).toHaveBeenCalledOnce());
      f.reconciled.reject(new Error("runtime unavailable"));
      await vi.waitFor(() => expect(f.onError).toHaveBeenCalledOnce());
      expect(f.manager.status()).toMatchObject({
        phase: "error", accountId: "fixture-account", userId: "fixture-user", error: "runtime unavailable",
      });
      expect(f.manager.status()).not.toHaveProperty("qrImage");
    } finally {
      await f.manager.dispose();
    }
  });

  it("does not report a binding when persistence fails", async () => {
    const f = fixture();
    try {
      await f.manager.begin();
      f.loginResult.resolve(connected);
      await vi.waitFor(() => expect(f.bind).toHaveBeenCalledOnce());
      f.persisted.reject(new Error("storage unavailable"));
      await vi.waitFor(() => expect(f.onError).toHaveBeenCalledOnce());
      expect(f.manager.status()).toMatchObject({ phase: "error", error: "storage unavailable" });
      expect(f.manager.status()).not.toHaveProperty("accountId");
      expect(f.onBindingsChanged).not.toHaveBeenCalled();
    } finally {
      await f.manager.dispose();
    }
  });
});

describe("account logout", () => {
  function fixtureBound(bound = true) {
    let binding: HermitKitBinding | undefined = bound
      ? { accountId: "bound-account", userId: "bound-user", boundAt: 1 } : undefined;
    const response = deferred<void>();
    const logout = vi.fn(() => response.promise);
    const unbind = vi.fn(async () => { binding = undefined; });
    const changed = vi.fn(async () => {});
    createClient.mockReturnValue({ logout });
    const manager = new LoginManager(
      { get: () => binding, unbind } as unknown as BindingStore,
      { baseUrl: "https://message.test", appBaseUrl: "https://app.test", stateDir: "/fixture/sdk", botAgent: "DSH/fixture", loginTimeoutMs: 1_000 },
      changed,
      () => binding ? { ...binding, phase: "online" } : { phase: "idle" },
      vi.fn(),
    );
    return { manager, response, logout, unbind, changed };
  }

  it("notifies AppSvr for the bound account before removing its local binding", async () => {
    const f = fixtureBound();
    try {
      const first = f.manager.unbind();
      const second = f.manager.unbind();
      expect(createClient).toHaveBeenCalledExactlyOnceWith({
        accountId: "bound-account", baseUrl: "https://message.test", appBaseUrl: "https://app.test",
        stateDir: "/fixture/sdk", botAgent: "DSH/fixture",
      });
      expect(f.logout).toHaveBeenCalledExactlyOnceWith("bound-user");
      expect(f.unbind).not.toHaveBeenCalled();
      expect(f.manager.status()).toMatchObject({ phase: "online", accountId: "bound-account" });
      await expect(f.manager.begin()).rejects.toThrow("正在解绑账号");
      f.response.resolve();
      await expect(first).resolves.toEqual({ phase: "idle" });
      await expect(second).resolves.toEqual({ phase: "idle" });
      expect(f.unbind).toHaveBeenCalledOnce();
      expect(f.changed).toHaveBeenCalledOnce();
    } finally { f.response.resolve(); await f.manager.dispose(); }
  });

  it("preserves the binding after logout failure and permits an explicit retry", async () => {
    const f = fixtureBound();
    try {
      const request = f.manager.unbind();
      f.response.reject(new Error("logout failed: errcode=1001"));
      await expect(request).rejects.toThrow("errcode=1001");
      expect(f.unbind).not.toHaveBeenCalled();
      expect(f.changed).not.toHaveBeenCalled();
      expect(f.manager.status()).toMatchObject({ accountId: "bound-account", phase: "online" });
      f.logout.mockResolvedValueOnce();
      await expect(f.manager.unbind()).resolves.toEqual({ phase: "idle" });
      expect(f.logout).toHaveBeenCalledTimes(2);
    } finally { await f.manager.dispose(); }
  });

  it("does not notify AppSvr when there is no local binding", async () => {
    const f = fixtureBound(false);
    try {
      await expect(f.manager.unbind()).resolves.toEqual({ phase: "idle" });
      expect(createClient).not.toHaveBeenCalled();
      expect(f.logout).not.toHaveBeenCalled();
    } finally { await f.manager.dispose(); }
  });

  it.each([false, true])("drains a scan's pending binding write before unbinding (force=%s)", async (force) => {
    const f = fixture();
    try {
      await f.manager.begin();
      f.loginResult.resolve(connected);
      await vi.waitFor(() => expect(f.bind).toHaveBeenCalledOnce());
      const request = f.manager.unbind({ force });
      expect(f.logout).not.toHaveBeenCalled();
      expect(f.unbind).not.toHaveBeenCalled();
      f.persisted.resolve();
      f.reconciled.resolve();
      await expect(request).resolves.toEqual({ phase: "idle" });
      expect(f.logout).toHaveBeenCalledTimes(force ? 0 : 1);
      expect(f.unbind).toHaveBeenCalledOnce();
      expect(f.manager.status()).toEqual({ phase: "idle" });
    } finally {
      f.persisted.resolve(); f.reconciled.resolve(); await f.manager.dispose();
    }
  });

  it("drains an in-flight logout before disposal can close storage", async () => {
    const f = fixtureBound();
    try {
      const request = f.manager.unbind();
      let disposed = false;
      const stopping = f.manager.dispose().then(() => { disposed = true; });
      await Promise.resolve();
      expect(disposed).toBe(false);
      f.response.resolve();
      await Promise.all([request, stopping]);
      expect(f.unbind).toHaveBeenCalledOnce();
      expect(disposed).toBe(true);
    } finally { f.response.resolve(); await f.manager.dispose(); }
  });
});
