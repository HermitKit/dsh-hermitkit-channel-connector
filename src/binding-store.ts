import { readFile } from "node:fs/promises";
import { join } from "node:path";
import schema from "@deepseek-ai/schemastery";
import { defineDomain, type Domain, type DomainFacility } from "@deepseek-ai/dsh-storage-domain";
import { parse } from "yaml";
import { z } from "zod";
import type { HermitKitBinding, HermitKitSettings, HistorySyncCheckpoint } from "./types.js";

/** Namespace used by the pre-0.2 settings document, retained for migration. */
export const HERMITKIT_SETTINGS_NAMESPACE = "hermitkit" as const;

const legacyBindingSchema = schema.object({
  accountId: schema.string().min(1).max(128),
  userId: schema.string().max(128).default(""),
  boundAt: schema.number().step(1).min(0),
});

/** Legacy settings schema; current bindings live in the storage domain below. */
export const HermitKitSettingsSchema: schema<HermitKitSettings> = schema.object({
  binding: schema.union([legacyBindingSchema.required(), schema.const(undefined)]),
  bindings: schema.dict(legacyBindingSchema).default({}),
});

const bindingSchema = z.object({
  accountId: z.string().min(1).max(128),
  userId: z.string().max(128),
  boundAt: z.number().int().nonnegative(),
  clientIdGeneration: z.number().int().nonnegative().optional(),
});

const historySyncSchema = z.object({
  lastSyncTime: z.number().int().nonnegative(),
  pendingReplies: z.array(z.string()),
});
type HistorySyncSessions = Record<string, z.infer<typeof historySyncSchema>>;

const bindingStateSchema = z.object({
  // Persist even an empty first import so an old document never resurrects an unbound account.
  initialized: z.boolean(),
  binding: bindingSchema.optional(),
  historySyncSessions: z.record(z.string(), historySyncSchema).optional(),
});
const initialBindingState: z.infer<typeof bindingStateSchema> = { initialized: false };

export const hermitKitBindingSpec = defineDomain({
  name: "hermitkit_channel",
  version: 1,
  tables: {},
  global: {
    schema: bindingStateSchema,
    initial: initialBindingState,
  },
});

/** Owns the single account binding in DSH's durable storage domain. */
export class BindingStore {
  private writes: Promise<unknown> = Promise.resolve();
  private constructor(private readonly domain: Domain<typeof hermitKitBindingSpec>) {}

  /** Open durable state and import the old settings section once, before starting the monitor. */
  static async open(facility: DomainFacility, harnessHome: string): Promise<BindingStore> {
    const domain = await facility.open(hermitKitBindingSpec);
    const store = new BindingStore(domain);
    try {
      if (!domain.global.get().initialized) {
        const binding = await readLegacyBinding(harnessHome);
        await domain.global.set({ initialized: true, ...(binding === undefined ? {} : { binding }) });
      }
      return store;
    } catch (error) {
      await domain.close();
      throw error;
    }
  }

  /** Read the committed binding; a failed write never changes this snapshot. */
  get(): HermitKitBinding | undefined {
    const binding = this.domain.global.get().binding;
    return binding === undefined ? undefined : { ...binding };
  }

  /** Persist a binding after login has completed. */
  async bind(binding: HermitKitBinding): Promise<void> {
    const parsed = bindingSchema.parse({ ...binding, clientIdGeneration: binding.boundAt });
    await this.write(() => this.domain.global.set({ initialized: true, binding: parsed }));
  }

  /** Remove the binding while leaving the SDK credential available for later use. */
  async unbind(): Promise<void> {
    await this.write(async () => {
      if (this.get() !== undefined) await this.domain.global.set({ initialized: true });
    });
  }

  hasHistorySync(): boolean {
    return this.domain.global.get().historySyncSessions !== undefined;
  }

  getHistorySync(localSessionId: string): HistorySyncCheckpoint | undefined {
    const value = this.domain.global.get().historySyncSessions?.[localSessionId];
    return value === undefined ? undefined : structuredClone(value);
  }

  /** Remember that initial enablement is done, even before any upload succeeds. */
  initializeHistorySync(binding: HermitKitBinding): Promise<boolean> {
    return this.writeHistorySync(binding, (sessions) => sessions ?? {});
  }

  saveHistorySync(binding: HermitKitBinding, localSessionId: string, checkpoint: HistorySyncCheckpoint): Promise<boolean> {
    const parsed = historySyncSchema.parse(checkpoint);
    return this.writeHistorySync(binding, (sessions) => ({ ...sessions, [localSessionId]: parsed }));
  }

  /** Merge inside the write queue so concurrent sessions cannot lose each other's progress. */
  private writeHistorySync(
    binding: HermitKitBinding,
    update: (sessions: HistorySyncSessions | undefined) => HistorySyncSessions,
  ): Promise<boolean> {
    return this.write(async () => {
      const current = this.domain.global.get();
      // A retired runtime must never overwrite a new binding's checkpoints.
      if (current.binding?.accountId !== binding.accountId
        || current.binding.boundAt !== binding.boundAt
        || current.binding.userId !== binding.userId) return false;
      await this.domain.global.set({ ...current, historySyncSessions: update(current.historySyncSessions) });
      return true;
    });
  }

  async close(): Promise<void> {
    await this.writes;
    await this.domain.close();
  }

  private write<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.writes.then(operation, operation);
    this.writes = task.catch(() => undefined);
    return task;
  }
}

async function readLegacyBinding(harnessHome: string): Promise<HermitKitBinding | undefined> {
  // DSH 0.2 settings renames this document before importing profile config.
  // Reading both names also covers a rename concurrent with plugin activation.
  for (const filename of ["settings.yaml", "settings.yaml.imported"]) {
    let text: string;
    try {
      text = await readFile(join(harnessHome, filename), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    const document: unknown = parse(text);
    if (typeof document !== "object" || document === null || Array.isArray(document)) continue;
    const section: unknown = (document as Record<string, unknown>)[HERMITKIT_SETTINGS_NAMESPACE];
    if (section === undefined) continue;
    // Schemastery's callable schema validates the unknown document at runtime.
    const settings = HermitKitSettingsSchema(section as HermitKitSettings);
    const binding = settings.binding ?? Object.values(settings.bindings).sort((left, right) => right.boundAt - left.boundAt)[0];
    return binding === undefined ? undefined : bindingSchema.parse(binding);
  }
  return undefined;
}
