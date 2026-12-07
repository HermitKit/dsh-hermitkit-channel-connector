import {
  MessageType,
  splitHistoryBatches,
  type ApiExchange,
  type ApiRequestSpec,
  type ImportHistoryMessage,
} from "@hermitkit/hermitkit-channel-sdk";
import type {
  HermitKitHistorySyncBatch,
  HermitKitHistorySyncDebugResult,
  HermitKitHistorySyncHttp,
  HermitKitHistorySyncPreview,
} from "./types.js";

const PREVIEW_TEXT_CHARS = 80;
const RESPONSE_BODY_MAX_CHARS = 8_000;
const SENSITIVE_DEBUG_HEADERS = new Set([
  "proxy-authorization", "cookie", "set-cookie", "x-api-key", "wx-ac-ticket", "hermitkit-ticket",
]);

/**
 * Uploads one batch and returns the AppSvr errcode; transport failures throw.
 * `onExchange` should be called with the HTTP exchange once it settles.
 */
export type HistoryBatchUploader = (
  messages: ImportHistoryMessage[],
  onExchange: (exchange: ApiExchange) => void,
) => Promise<number>;

/** Builds a curl template for each batch without exposing the bot token. */
export interface HistoryCurlOptions {
  readonly buildRequest: (messages: ImportHistoryMessage[]) => ApiRequestSpec;
  /** Build curl commands only; do not call `upload`. */
  readonly dryRun: boolean;
}

/**
 * Upload exported history with the same ordering and batching as sync_msgs,
 * recording per-batch diagnostics. Stops at the first failing batch, except in
 * dry-run mode where every batch gets a curl command and nothing is sent.
 */
export async function runHistorySyncDebug(
  params: {
    readonly sessionId: string;
    readonly localSessionId: string;
    readonly exportMessages: () => Promise<readonly ImportHistoryMessage[]>;
    readonly upload: HistoryBatchUploader;
    readonly curl?: HistoryCurlOptions;
  },
  now: () => number = Date.now,
): Promise<HermitKitHistorySyncDebugResult> {
  const exportStarted = now();
  const messages = sortHistory(await params.exportMessages());
  const exportDurationMs = now() - exportStarted;
  const curl = params.curl?.dryRun ? params.curl : undefined;

  const batches: HermitKitHistorySyncBatch[] = [];
  let success = true;
  const split = splitHistoryBatches(messages);
  for (let index = 0; index < split.length && success; index += 1) {
    const batch = split[index];
    const base = batchSummary(batch, index);
    if (curl) {
      batches.push({ ...base, durationMs: 0, curl: toCurl(curl.buildRequest(batch)) });
      continue;
    }
    const started = now();
    let http: HermitKitHistorySyncHttp | undefined;
    const onExchange = (exchange: ApiExchange): void => {
      http = toHttpDebug(exchange, batch.length, params.sessionId);
    };
    try {
      const errcode = await params.upload(batch, onExchange);
      batches.push({ ...base, durationMs: now() - started, errcode, ...(http ? { http } : {}) });
      success = errcode === 0;
    } catch (error) {
      batches.push({
        ...base,
        durationMs: now() - started,
        error: describeError(error),
        ...(http ? { http } : {}),
      });
      success = false;
    }
  }

  return {
    sessionId: params.sessionId,
    localSessionId: params.localSessionId,
    exported: messages.length,
    userMessages: messages.filter((message) => message.message_type === MessageType.USER).length,
    botMessages: messages.filter((message) => message.message_type === MessageType.BOT).length,
    totalBytes: jsonBytes(messages),
    exportDurationMs,
    batches,
    success,
    dryRun: curl !== undefined,
    preview: messages.map(previewHistoryMessage),
  };
}

function batchSummary(batch: readonly ImportHistoryMessage[], index: number): Omit<HermitKitHistorySyncBatch, "durationMs"> {
  return {
    index,
    count: batch.length,
    bytes: jsonBytes(batch),
    firstClientId: batch[0].client_id,
    lastClientId: batch[batch.length - 1].client_id,
  };
}

/** Render a POSIX-shell curl template with the body inline. */
export function toCurl(request: ApiRequestSpec): string {
  const parts = [`curl -sS -X ${request.method} ${shellQuote(request.url)}`];
  for (const [name, value] of Object.entries(redactDebugHeaders(request.headers))) {
    // curl computes Content-Length from the inline body.
    if (name.toLowerCase() === "content-length") continue;
    parts.push(`-H ${shellQuote(`${name}: ${value}`)}`);
  }
  // --data-raw sends the argument verbatim (no @file interpretation).
  parts.push(`--data-raw ${shellQuote(request.body)}`);
  return parts.join(" \\\n  ");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

function redactDebugHeaders(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => {
    const key = name.toLowerCase();
    if (key === "authorization") return [name, "Bearer <bot-token>"];
    return [name, SENSITIVE_DEBUG_HEADERS.has(key) ? "<redacted>" : value];
  }));
}

function toHttpDebug(exchange: ApiExchange, messageCount: number, sessionId: string): HermitKitHistorySyncHttp {
  return {
    method: exchange.method,
    url: exchange.url,
    requestHeaders: redactDebugHeaders(exchange.requestHeaders),
    requestBytes: exchange.requestBytes,
    requestBodyPreview: JSON.stringify({ session_id: sessionId, message_count: messageCount }),
    startedAt: exchange.startedAt,
    durationMs: exchange.durationMs,
    ...(exchange.status === undefined ? {} : { status: exchange.status }),
    ...(exchange.responseHeaders ? { responseHeaders: redactDebugHeaders(exchange.responseHeaders) } : {}),
    ...(exchange.responseBody === undefined ? {} : { responseBody: truncate(exchange.responseBody, RESPONSE_BODY_MAX_CHARS) }),
    ...(exchange.error === undefined ? {} : { error: exchange.error }),
  };
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…(truncated, totalLen=${String(value.length)})` : value;
}

/** Include `cause` so `fetch failed` shows the underlying DNS/TCP/TLS error. */
function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const cause = (error as { cause?: unknown } | null)?.cause;
  if (cause === undefined || cause === null) return message;
  const record = cause as { code?: unknown; message?: unknown };
  const detail = [typeof record.code === "string" ? record.code : "", typeof record.message === "string" ? record.message : String(cause)]
    .filter(Boolean)
    .join(" ");
  return `${message} (cause: ${detail})`;
}

/** Same order the SDK uses for sync_msgs: create time, then client_id. */
function sortHistory(messages: readonly ImportHistoryMessage[]): ImportHistoryMessage[] {
  return [...messages].sort((left, right) => left.create_time_ms - right.create_time_ms
    || (left.client_id < right.client_id ? -1 : left.client_id > right.client_id ? 1 : 0));
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function previewHistoryMessage(message: ImportHistoryMessage): HermitKitHistorySyncPreview {
  const text = message.item_list
    .map((item) => item.text_item?.text
      ?? item.thinking_item?.text
      ?? (item.tool_call_start_item ? `[tool] ${item.tool_call_start_item.tool_name ?? ""}` : undefined)
      ?? item.tool_call_result_item?.summary
      ?? "")
    .find((value) => value.trim() !== "") ?? "";
  const compact = text.replace(/\s+/gu, " ").trim();
  return {
    clientId: message.client_id,
    messageType: message.message_type,
    createTimeMs: message.create_time_ms,
    itemTypes: message.item_list.map((item) => item.type ?? 0),
    text: compact.length > PREVIEW_TEXT_CHARS ? `${compact.slice(0, PREVIEW_TEXT_CHARS)}…` : compact,
  };
}
