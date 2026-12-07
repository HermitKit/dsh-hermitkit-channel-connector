export interface DebugModel {
  readonly id: string;
  readonly name: string;
  readonly reasoning_levels: readonly string[];
  readonly default_reasoning_level?: string;
}

export interface DebugSession {
  readonly sessionid: string;
  readonly desc: string;
  readonly model?: string | null;
  readonly reasoning_level?: string | null;
}

export interface DebugModelSnapshot {
  readonly digest?: string;
  readonly modelInfo: { readonly models: readonly DebugModel[]; readonly default_model?: string } | null;
  readonly sessions: readonly DebugSession[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Debug replies retain the catalog when list_session sends only an unchanged digest. */
export function readDebugModelSnapshot(
  value: Record<string, unknown>,
  requestedDigest: unknown,
  previous?: DebugModelSnapshot,
): DebugModelSnapshot | undefined {
  if (value.action !== "list_session_resp" || value.ret !== 0) return previous;
  if (typeof requestedDigest === "string" && requestedDigest === value.digest) {
    return previous?.digest === value.digest ? previous : undefined;
  }
  if (!Array.isArray(value.sessions)) throw new Error("会话列表格式无效。");
  const sessions: DebugSession[] = value.sessions.map((session) => {
    if (!record(session) || typeof session.sessionid !== "string" || typeof session.desc !== "string") {
      throw new Error("会话信息格式无效。");
    }
    return { sessionid: session.sessionid, desc: session.desc,
      model: typeof session.model === "string" ? session.model : null,
      reasoning_level: typeof session.reasoning_level === "string" ? session.reasoning_level : null };
  });
  let modelInfo: DebugModelSnapshot["modelInfo"] = null;
  if (value.model_info !== undefined && value.model_info !== null) {
    const info = value.model_info;
    if (!record(info) || !Array.isArray(info.models)) throw new Error("模型目录格式无效。");
    const models = info.models.map((model): DebugModel => {
      if (!record(model) || typeof model.id !== "string" || typeof model.name !== "string"
        || !Array.isArray(model.reasoning_levels) || !model.reasoning_levels.every((level) => typeof level === "string")) {
        throw new Error("模型信息格式无效。");
      }
      return { id: model.id, name: model.name, reasoning_levels: model.reasoning_levels as string[],
        ...(typeof model.default_reasoning_level === "string" ? { default_reasoning_level: model.default_reasoning_level } : {}) };
    });
    modelInfo = { models, ...(typeof info.default_model === "string" ? { default_model: info.default_model } : {}) };
  }
  return { sessions, modelInfo, ...(typeof value.digest === "string" ? { digest: value.digest } : {}) };
}
