import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Context } from "@deepseek-ai/cordis";
import Storage from "@deepseek-ai/dsh-storage";
import * as StorageDomain from "@deepseek-ai/dsh-storage-domain";
import * as StorageJson from "@deepseek-ai/dsh-storage-json";
import { afterEach, describe, expect, it } from "vitest";
import { BindingStore, hermitKitBindingSpec } from "./binding-store.js";

const contexts: Context[] = [];
const homes: string[] = [];
const binding = { accountId: "account-1", userId: "user-1", boundAt: 1_000 };

async function home(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "hermitkit-binding-"));
  homes.push(directory);
  return directory;
}

async function harness(directory: string): Promise<Context> {
  const ctx = new Context();
  contexts.push(ctx);
  await ctx.plugin(Storage);
  await ctx.plugin(StorageJson, { root: join(directory, "storages") });
  await ctx.plugin(StorageDomain, { backend: "json" });
  return ctx;
}

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose();
  for (const directory of homes.splice(0)) await rm(directory, { recursive: true, force: true });
});

describe("BindingStore on DSH 0.2 storage", () => {
  it.each(["settings.yaml", "settings.yaml.imported"])("imports %s once and does not resurrect an unbound account", async (filename) => {
    const directory = await home();
    const legacy = JSON.stringify({ hermitkit: { binding, bindings: {} }, other: { keep: "unchanged" } });
    await writeFile(join(directory, filename), legacy);
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    expect(store.get()).toMatchObject(binding);
    expect(await readFile(join(directory, filename), "utf8")).toBe(legacy);
    await store.unbind();
    await store.close();
    await ctx.fiber.dispose();

    const restarted = await harness(directory);
    const reloaded = await BindingStore.open(restarted.storageDomain, directory);
    expect(reloaded.get()).toBeUndefined();
    await reloaded.close();
  });

  it("migrates the newest per-session legacy binding with its default user id", async () => {
    const directory = await home();
    await writeFile(join(directory, "settings.yaml"), JSON.stringify({
      hermitkit: { bindings: { first: binding, second: { accountId: "newer", boundAt: 2_000 } } },
    }));
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    expect(store.get()).toEqual({ accountId: "newer", userId: "", boundAt: 2_000 });
    await store.close();
  });

  it("persists a newly bound account across a complete host restart", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    expect(store.get()).toBeUndefined();
    await store.bind(binding);
    const copy = store.get()!;
    expect(copy.clientIdGeneration).toBe(binding.boundAt);
    Object.assign(copy, { accountId: "caller-mutation" });
    expect(store.get()).toMatchObject(binding);
    await store.close();
    await ctx.fiber.dispose();

    const restarted = await harness(directory);
    const reloaded = await BindingStore.open(restarted.storageDomain, directory);
    expect(reloaded.get()).toMatchObject(binding);
    expect(reloaded.get()!.clientIdGeneration).toBe(binding.boundAt);
    await reloaded.close();
  });

  it("keeps the committed binding when the JSON backend refuses a write, then permits a retry", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    await store.bind(binding);
    const path = join(directory, "storages", `${hermitKitBindingSpec.name}.json`);
    await rename(path, `${path}.saved`);
    await mkdir(path);
    const next = { ...binding, accountId: "account-2" };
    await expect(store.bind(next)).rejects.toThrow();
    expect(store.get()).toMatchObject(binding);
    await rm(path, { recursive: true });
    await rename(`${path}.saved`, path);
    await store.bind(next);
    expect(store.get()).toMatchObject(next);
    await store.close();
  });

  it("does not mark an invalid legacy binding as migrated, allowing correction and retry", async () => {
    const directory = await home();
    await writeFile(join(directory, "settings.yaml"), JSON.stringify({ hermitkit: { binding: { ...binding, accountId: "" } } }));
    const ctx = await harness(directory);
    await expect(BindingStore.open(ctx.storageDomain, directory)).rejects.toThrow();
    await writeFile(join(directory, "settings.yaml"), JSON.stringify({ hermitkit: { binding } }));
    const store = await BindingStore.open(ctx.storageDomain, directory);
    expect(store.get()).toMatchObject(binding);
    await store.close();
  });

  it("persists independent session timestamps and deferred reply ids across restart", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    await store.bind(binding);
    expect(store.hasHistorySync()).toBe(false);
    await store.saveHistorySync(binding, "local", { lastSyncTime: 12_345, pendingReplies: ["dsh:reply"] });
    await store.saveHistorySync(binding, "other", { lastSyncTime: 678, pendingReplies: [] });
    const copy = store.getHistorySync("local")!;
    (copy.pendingReplies as string[]).push("caller-mutation");
    await store.close();
    await ctx.fiber.dispose();
    const restarted = await harness(directory);
    const reloaded = await BindingStore.open(restarted.storageDomain, directory);
    expect(reloaded.hasHistorySync()).toBe(true);
    expect(reloaded.getHistorySync("local")).toEqual({ lastSyncTime: 12_345, pendingReplies: ["dsh:reply"] });
    expect(reloaded.getHistorySync("other")).toEqual({ lastSyncTime: 678, pendingReplies: [] });
    await reloaded.close();
  });

  it("remembers initial enablement across restart before any upload completes", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    await store.bind(binding);
    await expect(store.initializeHistorySync(binding)).resolves.toBe(true);
    await store.close();
    await ctx.fiber.dispose();
    const restarted = await harness(directory);
    const reloaded = await BindingStore.open(restarted.storageDomain, directory);
    expect(reloaded.hasHistorySync()).toBe(true);
    expect(reloaded.getHistorySync("local")).toBeUndefined();
    await reloaded.close();
  });

  it("merges concurrent session commits without overwriting another session's progress", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    await store.bind(binding);
    await Promise.all(Array.from({ length: 13 }, (_, index) => store.saveHistorySync(binding, String(index), {
      lastSyncTime: 1_000 + index, pendingReplies: ["reply-" + String(index)],
    })));
    await store.initializeHistorySync(binding);
    await store.close();
    const reloaded = await BindingStore.open(ctx.storageDomain, directory);
    for (let index = 0; index < 13; index += 1) {
      expect(reloaded.getHistorySync(String(index))).toEqual({
        lastSyncTime: 1_000 + index, pendingReplies: ["reply-" + String(index)],
      });
    }
    await reloaded.close();
  });

  it("resets synchronization on rebind and rejects checkpoints from the previous login", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    await store.bind(binding);
    await store.saveHistorySync(binding, "local", { lastSyncTime: 100, pendingReplies: [] });
    const replacement = { ...binding, boundAt: 2_000 };
    await store.bind(replacement);
    expect(store.hasHistorySync()).toBe(false);
    expect(store.getHistorySync("local")).toBeUndefined();
    await expect(store.saveHistorySync(binding, "local", { lastSyncTime: 200, pendingReplies: [] })).resolves.toBe(false);
    await expect(store.initializeHistorySync(binding)).resolves.toBe(false);
    expect(store.get()).toMatchObject({ ...replacement, clientIdGeneration: replacement.boundAt });
    await store.unbind();
    await expect(store.saveHistorySync(replacement, "local", { lastSyncTime: 300, pendingReplies: [] })).resolves.toBe(false);
    await expect(store.initializeHistorySync(replacement)).resolves.toBe(false);
    expect(store.get()).toBeUndefined();
    await store.close();
  });

  it("does not advance the committed synchronization time when durable storage rejects the write", async () => {
    const directory = await home();
    const ctx = await harness(directory);
    const store = await BindingStore.open(ctx.storageDomain, directory);
    await store.bind(binding);
    await store.saveHistorySync(binding, "local", { lastSyncTime: 100, pendingReplies: [] });
    await store.saveHistorySync(binding, "other", { lastSyncTime: 400, pendingReplies: ["dsh:other"] });
    const path = join(directory, "storages", hermitKitBindingSpec.name + ".json");
    await rename(path, path + ".saved");
    await mkdir(path);
    await expect(store.saveHistorySync(binding, "local", { lastSyncTime: 200, pendingReplies: [] })).rejects.toThrow();
    expect(store.getHistorySync("local")?.lastSyncTime).toBe(100);
    await rm(path, { recursive: true });
    await rename(path + ".saved", path);
    await store.saveHistorySync(binding, "local", { lastSyncTime: 200, pendingReplies: [] });
    expect(store.getHistorySync("local")?.lastSyncTime).toBe(200);
    expect(store.getHistorySync("other")).toEqual({ lastSyncTime: 400, pendingReplies: ["dsh:other"] });
    await store.close();
  });
});
