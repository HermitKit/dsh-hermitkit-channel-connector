import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const STORE_DIR_NAME = "dsh-inbound-client-ids";
const STORE_VERSION = 2;

interface PersistedSession {
  readonly version: number;
  readonly scope: string;
  /** DSH user message id → client_id of the channel message it came from. */
  readonly clientIds: Readonly<Record<string, string>>;
}

/**
 * Remembers which channel client_id each forwarded user message had, so a
 * later history upload in the same scope reuses it instead of generating a new id.
 *
 * DSH does not allow connector fields on a `user` message source, so the
 * mapping lives beside the transcript, one JSON file per binding scope/session.
 * Unscoped v1 files cannot establish provenance and are never reused.
 */
export class InboundClientIdStore {
  private readonly sessions = new Map<string, Map<string, string>>();
  private operation = Promise.resolve();

  constructor(readonly directory: string) {}

  /** Resolve the same state directory convention used by the channel SDK. */
  static forStateDir(stateDir?: string): InboundClientIdStore {
    const configured = stateDir?.trim() || process.env.HERMITKIT_STATE_DIR?.trim();
    const base = configured ? resolveStatePath(configured) : path.join(homedir(), ".hermitkit");
    return new InboundClientIdStore(path.join(base, STORE_DIR_NAME));
  }

  /** Record one mapping; empty client_ids are ignored. Resolves after it is durable. */
  record(scope: string, localSessionId: string, dshMessageId: string, clientId: string | undefined, isCurrent = () => true): Promise<void> {
    assertScope(scope);
    const sessionId = localSessionId.trim();
    const messageId = dshMessageId.trim();
    const value = clientId?.trim();
    if (!sessionId || !messageId || !value) return Promise.resolve();
    return this.enqueue(async () => {
      const map = await this.load(scope, sessionId);
      if (!isCurrent()) return;
      if (map.get(messageId) === value) return;
      const previous = map.get(messageId);
      map.set(messageId, value);
      try {
        await this.persist(scope, sessionId, map);
      } catch (error) {
        if (previous === undefined) map.delete(messageId);
        else map.set(messageId, previous);
        throw error;
      }
    });
  }

  /** Return every mapping of one local session after pending writes settle. */
  lookup(scope: string, localSessionId: string): Promise<ReadonlyMap<string, string>> {
    assertScope(scope);
    return this.enqueue(async () => new Map(await this.load(scope, localSessionId.trim())));
  }

  private async load(scope: string, sessionId: string): Promise<Map<string, string>> {
    const key = JSON.stringify([scope, sessionId]);
    const cached = this.sessions.get(key);
    if (cached !== undefined) return cached;
    const map = new Map<string, string>();
    try {
      const parsed = JSON.parse(await readFile(this.filePath(scope, sessionId), "utf8")) as Partial<PersistedSession>;
      if (parsed.version === STORE_VERSION && parsed.scope === scope
        && parsed.clientIds && typeof parsed.clientIds === "object") {
        for (const [messageId, clientId] of Object.entries(parsed.clientIds)) {
          if (typeof clientId === "string" && clientId !== "") map.set(messageId, clientId);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    this.sessions.set(key, map);
    return map;
  }

  private async persist(scope: string, sessionId: string, map: ReadonlyMap<string, string>): Promise<void> {
    const target = this.filePath(scope, sessionId);
    await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
    const temp = `${target}.${String(process.pid)}.tmp`;
    const body: PersistedSession = { version: STORE_VERSION, scope, clientIds: Object.fromEntries(map) };
    await writeFile(temp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
    await rename(temp, target);
  }

  private filePath(scope: string, sessionId: string): string {
    // Session ids are DSH-generated; keep file names safe regardless.
    return path.join(this.directory, scope, `${encodeURIComponent(sessionId)}.json`);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.operation.then(task);
    this.operation = run.then(() => undefined, () => undefined);
    return run;
  }
}

function assertScope(scope: string): void {
  if (!/^[a-f0-9]{32}$/u.test(scope)) throw new Error("消息 client_id scope 无效。");
}

function resolveStatePath(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return path.join(homedir(), value.slice(2));
  return path.resolve(value);
}
