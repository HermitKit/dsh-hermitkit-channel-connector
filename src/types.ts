/** Durable association between this connector and its single channel account. */
export interface HermitKitBinding {
  readonly accountId: string;
  readonly userId: string;
  readonly boundAt: number;
  /** Absent on pre-generation bindings so upgrading preserves their existing IDs. */
  readonly clientIdGeneration?: number;
}

/** One session's upload watermark and replies deferred until their turn ends. */
export interface HistorySyncCheckpoint {
  readonly lastSyncTime: number;
  readonly pendingReplies: readonly string[];
}

export interface HermitKitHistorySyncStatus {
  readonly phase: "initial" | "incremental" | "idle" | "error";
  readonly completed: number;
  readonly total: number;
  /** Present only on session status; there is no account-wide watermark. */
  readonly lastSyncTime?: number;
  readonly error?: string;
}

/** Legacy settings section read once when upgrading to DSH 0.2. */
export interface HermitKitSettings {
  /** Current one-account binding. */
  readonly binding?: HermitKitBinding;
  /**
   * Legacy per-session bindings kept only so an upgrade can read the old
   * settings document. New writes clear this map and use `binding` instead.
   */
  readonly bindings: Record<string, HermitKitBinding>;
}

/** Login and monitor states displayed by the browser settings card. */
export type HermitKitPhase =
  | "idle"
  | "starting"
  | "qr"
  | "scanned"
  | "verify-code"
  | "online"
  | "offline"
  | "expired"
  | "error";

/** Public status for the connector account. Tokens and context tokens are never included. */
export interface HermitKitAccountStatus {
  readonly phase: HermitKitPhase;
  readonly qrImage?: string;
  readonly qrUrl?: string;
  readonly verifyRetry?: boolean;
  readonly accountId?: string;
  readonly userId?: string;
  readonly boundAt?: number;
  readonly error?: string;
  readonly lastInboundAt?: number;
  readonly historySync?: HermitKitHistorySyncStatus;
}

/** Public status for one DSH local session. */
export interface HermitKitSessionStatus {
  readonly sessionId: string;
  readonly enabled: boolean;
  readonly phase: HermitKitPhase;
  readonly qrImage?: string;
  readonly qrUrl?: string;
  readonly verifyRetry?: boolean;
  readonly accountId?: string;
  readonly userId?: string;
  readonly boundAt?: number;
  readonly error?: string;
  readonly lastInboundAt?: number;
  readonly historySync?: HermitKitHistorySyncStatus;
}

/** Readable session row rendered in Settings. */
export interface HermitKitSessionView {
  readonly id: string;
  readonly title: string;
  readonly workspace: string;
  readonly createdAt: number;
  readonly live: boolean;
  readonly persisted: boolean;
  readonly status: HermitKitSessionStatus;
}

/** Complete Settings snapshot. */
export interface HermitKitConnectorSnapshot {
  readonly account: HermitKitAccountStatus;
  readonly sessions: readonly HermitKitSessionView[];
}

/** One control response captured before it is sent to iLink. */
export interface HermitKitDebugOutboundMessage {
  readonly to: string;
  readonly text: string;
  readonly sessionId: string;
  readonly contextToken?: string;
}

/** Result of injecting a control message into the SDK for diagnostics. */
export interface HermitKitDebugResult {
  readonly handled: boolean;
  readonly outbound: readonly HermitKitDebugOutboundMessage[];
}

/** One channel message emitted while exercising a DSH agent session. */
export interface HermitKitMessageDebugOutbound {
  readonly kind: "text" | "stream";
  readonly action: string;
  readonly to: string;
  readonly sessionId: string;
  readonly contextToken?: string;
  readonly text?: string;
  readonly end?: boolean;
  readonly clientId?: string;
}

/** Result of routing a simulated protocol message through the DSH agent. */
export interface HermitKitMessageDebugResult {
  readonly localSessionId: string;
  readonly outbound: readonly HermitKitMessageDebugOutbound[];
}

/** Handle returned when a live Agent debug message has been started. */
export interface HermitKitMessageDebugStart {
  readonly debugId: string;
  readonly localSessionId: string;
  readonly cursor: number;
}

/** Incremental result returned while a live Agent debug message is running. */
export interface HermitKitMessageDebugPoll {
  readonly debugId: string;
  readonly localSessionId: string;
  readonly cursor: number;
  readonly done: boolean;
  readonly outbound: readonly HermitKitMessageDebugOutbound[];
  readonly error?: string;
}

/** Redacted HTTP exchange of one importHistoryMsgs call. */
export interface HermitKitHistorySyncHttp {
  readonly method: string;
  readonly url: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly requestBytes: number;
  /** Request body prefix; the full body can be hundreds of KiB. */
  readonly requestBodyPreview: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly status?: number;
  readonly responseHeaders?: Readonly<Record<string, string>>;
  readonly responseBody?: string;
  readonly error?: string;
}

/** One importHistoryMsgs call made by a debug history sync. */
export interface HermitKitHistorySyncBatch {
  readonly index: number;
  readonly count: number;
  readonly bytes: number;
  readonly firstClientId: string;
  readonly lastClientId: string;
  readonly durationMs: number;
  /** AppSvr errcode; absent when the request threw. */
  readonly errcode?: number;
  readonly error?: string;
  readonly http?: HermitKitHistorySyncHttp;
  /** Dry-run curl template with the request body and a bot token placeholder. */
  readonly curl?: string;
}

/** Short preview of one exported history message. */
export interface HermitKitHistorySyncPreview {
  readonly clientId: string;
  readonly messageType: number;
  readonly createTimeMs: number;
  readonly itemTypes: readonly number[];
  readonly text: string;
}

/** Result of exporting and uploading one session's history from the debug page. */
export interface HermitKitHistorySyncDebugResult {
  readonly sessionId: string;
  readonly localSessionId: string;
  readonly exported: number;
  readonly userMessages: number;
  readonly botMessages: number;
  readonly totalBytes: number;
  readonly exportDurationMs: number;
  readonly batches: readonly HermitKitHistorySyncBatch[];
  readonly success: boolean;
  /** True when requests were only built as curl commands and not sent. */
  readonly dryRun: boolean;
  readonly preview: readonly HermitKitHistorySyncPreview[];
}
