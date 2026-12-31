import type { Context } from "@deepseek-ai/cordis";
import type { InboundMessage, SetModelOptions } from "@hermitkit/hermitkit-channel-sdk";
import { DshAdapter } from "./dsh-adapter.js";
import type { InboundClientIdStore } from "./inbound-client-id-store.js";
import { OutboundTurn, type OutboundClient } from "./outbound-stream.js";

/** Bridges inbound channel messages to DSH and returns the correlated agent stream. */
export class AgentBridge {
  private readonly adapter: DshAdapter;

  constructor(
    ctx: Context,
    turnTimeoutMs: number,
    private readonly onError: (error: unknown) => void,
    inboundClientIds?: InboundClientIdStore,
  ) {
    this.adapter = new DshAdapter(ctx, turnTimeoutMs, inboundClientIds);
  }

  async handle(
    inbound: InboundMessage,
    client: OutboundClient,
    options?: { readonly recordClientId?: boolean; readonly clientIdScope?: string; readonly isCurrent?: () => boolean },
  ): Promise<void> {
    const localSessionId = inbound.localSessionId;
    const protocolSessionId = inbound.sessionId;
    if (localSessionId === undefined || protocolSessionId === undefined) {
      throw new Error("频道消息缺少可路由的 sessionId。");
    }
    const reply = { contextToken: inbound.contextToken, groupId: inbound.groupId };
    const outbound = new OutboundTurn(
      client,
      inbound.from,
      reply,
      protocolSessionId,
      this.onError,
      () => this.adapter.cancel(localSessionId),
      options?.clientIdScope,
      options?.isCurrent,
    );
    try {
      const result = await this.adapter.send(localSessionId, inbound, (progress) => outbound.push(progress), options);
      await outbound.complete(result);
      if (result.reason !== "aborted" && (!options?.isCurrent || options.isCurrent())) {
        try {
          client.completeTurn(inbound.from, { sessionId: protocolSessionId });
        } catch (error) {
          // Reporting completion must not turn an already delivered reply into
          // another agent-error reply. The SDK owns notification delivery/retry.
          this.onError(error);
        }
      }
    } catch (error) {
      if (options?.isCurrent && !options.isCurrent()) return;
      this.onError(error);
      try {
        await outbound.fail(error);
      } catch (sendError) {
        this.onError(sendError);
      }
    }
  }

  async setAccess(sessionId: string, preset: string): Promise<void> {
    await this.adapter.setAccess(sessionId, preset);
  }

  async setModel(sessionId: string, options: SetModelOptions): Promise<void> {
    await this.adapter.setModel(sessionId, options);
  }

  async dispose(): Promise<void> {
    await this.adapter.dispose();
  }
}
