import type { Context } from "@deepseek-ai/cordis";
import { installModelSelection, type Agent, type ModelSelection } from "@deepseek-ai/dsh-agent";
import type {} from "@deepseek-ai/dsh-agent-default-model";
import type {} from "@deepseek-ai/dsh-api-session-controller";
import { ReasoningEffortId } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import type { AgentModelInfo, CreateSessionOptions } from "@hermitkit/hermitkit-channel-sdk";

/** Preserve the complete route even when two providers expose the same model. */
export function modelId(provider: string, model: string): string {
  return `${encodeURIComponent(provider)}/${encodeURIComponent(model)}`;
}

function decodeModelId(id: string): ModelSelection {
  const parts = id.split("/");
  if (parts.length !== 2) throw new Error("无效的模型 ID。");
  const provider = decodeURIComponent(parts[0]!);
  const model = decodeURIComponent(parts[1]!);
  if (!provider || !model || modelId(provider, model) !== id) throw new Error("无效的模型 ID。");
  return { provider, model };
}

export async function getModelInfo(ctx: Context): Promise<AgentModelInfo> {
  const defaults = ctx.agentDefaultModel.currentSelection();
  const groups = await Promise.all(ctx.llm.listProviders().map(async (provider) => {
    const models = await ctx.llm.listModels(provider.id);
    return Promise.all(models.map(async (model) => {
      const resolved = await ctx.llm.resolveModelInfo(provider.id, model.id);
      const levels = resolved.reasoning?.efforts.map((effort) => String(effort.id)) ?? [];
      const configured = provider.id === defaults.provider && model.id === defaults.model
        ? defaults.reasoningEffort : undefined;
      const effort = configured !== undefined && levels.includes(configured)
        ? configured : resolved.reasoning?.defaultEffort;
      return { id: modelId(provider.id, model.id), name: `${provider.name} / ${model.name}`,
        reasoningLevels: levels, ...(effort === undefined ? {} : { defaultReasoningLevel: String(effort) }) };
    }));
  }));
  const models = groups.flat();
  const defaultModel = modelId(defaults.provider, defaults.model);
  return { models, ...(models.some((model) => model.id === defaultModel) ? { defaultModel } : {}) };
}

/** Resolve only the chosen route; do not carry another model's effort across. */
export async function creationModelSelection(ctx: Context, options?: CreateSessionOptions): Promise<ModelSelection> {
  const defaults = ctx.agentDefaultModel.currentSelection();
  const route = options?.model === undefined ? defaults : decodeModelId(options.model);
  if (options?.model !== undefined && !(await ctx.llm.listModels(route.provider)).some((model) => model.id === route.model)) {
    throw new Error(`不支持模型 ${options.model}。`);
  }
  const resolved = await ctx.llm.resolveModelInfo(route.provider, route.model);
  const sameModel = route.provider === defaults.provider && route.model === defaults.model;
  const effort = options?.reasoningLevel ?? (sameModel ? defaults.reasoningEffort : undefined)
    ?? resolved.reasoning?.defaultEffort;
  if (options?.reasoningLevel !== undefined && !resolved.reasoning?.efforts.some((item) => item.id === effort)) {
    throw new Error(`模型 ${modelId(route.provider, route.model)} 不支持思考等级 ${options.reasoningLevel}。`);
  }
  return { provider: route.provider, model: route.model,
    ...(effort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effort) }) };
}

const initialSelections = new WeakMap<Session, ModelSelection>();
const installedSelections = new WeakSet<Agent>();

function agentModel(agent: Agent) {
  return (agent as { readonly model?: {
    current(): Readonly<ModelSelection> | undefined;
    select(selection: Readonly<ModelSelection>): void;
  } }).model;
}

function nativeSelection(value: { provider: string; model: string; reasoningEffort?: string }): ModelSelection {
  return { provider: value.provider, model: value.model,
    ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(value.reasoningEffort) }) };
}

/** Prefer pending native choices; a request header alone can precede a GUI switch. */
export function sessionModelSelection(ctx: Context, session: Session): ModelSelection | undefined {
  const agent = ctx.agents?.get(session.id);
  const model = agent && agentModel(agent);
  if (model) return model.current();
  const state = ctx.sessionProjections.stateOf(session, "modelSelection") as
    { readonly pending?: ModelSelection | null } | undefined;
  const pending = state?.pending;
  if (pending) return nativeSelection(pending);
  if (state === undefined && initialSelections.has(session)) return initialSelections.get(session);
  const header = session.requestHeader();
  if (header) return nativeSelection(header.config);
  return initialSelections.get(session);
}

/** The getter keeps native GUI changes authoritative for subsequent requests. */
export function installSessionModelSelection(ctx: Context, agent: Agent, fallback: ModelSelection): void {
  initialSelections.set(agent.session, fallback);
  const model = agentModel(agent);
  if (model) {
    model.select(fallback);
    return;
  }
  if (installedSelections.has(agent)) return;
  // Run outside native GUI selection hooks so their previous cached choice
  // cannot overwrite a newer durable selection from the channel.
  const on: Context["on"] = (event, listener) => agent.ctx.on(event, listener, { prepend: true });
  // DSH 0.2.0/0.2.1 pass a mutable selection state; newer Agents own it.
  const installLegacy = installModelSelection as (
    context: Context,
    state: { readonly current: ModelSelection; assembled: undefined },
  ) => void;
  installLegacy(agent.ctx.extend({ on }), {
    get current() { return sessionModelSelection(ctx, agent.session) ?? fallback; },
    assembled: undefined,
  });
  installedSelections.add(agent);
}

export async function restoreModelSelection(ctx: Context, agent: Agent): Promise<void> {
  if (agentModel(agent)) {
    installModelSelection(agent.ctx);
    return;
  }
  let selection = sessionModelSelection(ctx, agent.session);
  if (selection === undefined || ctx.sessionProjections.stateOf(agent.session, "modelSelection") === undefined) {
    // Standalone hosts may not install the native projection. Read only on
    // activation, never for every row in the periodic session listing.
    const { events } = await ctx.sessionQuery.readSession(agent.session.id);
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i]!;
      if (event.type === "model/selection") { selection = nativeSelection(event.data); break; }
      if (event.type === "request/header") { selection = nativeSelection(event.data.header.config); break; }
    }
  }
  installSessionModelSelection(ctx, agent, selection ?? ctx.agentDefaultModel.currentSelection());
}
