import type { Context } from "@deepseek-ai/cordis";
import type { ApprovalOutcome } from "@deepseek-ai/dsh-user-approval";
import type {} from "@deepseek-ai/dsh-user-approval";

/** Returns unavailable for approval requests belonging to channel-forwarded turns. */
export class ForwardingApprovalGate {
  private readonly activeSessions = new Map<string, number>();
  private readonly disposeListener: () => void;

  constructor(ctx: Context) {
    this.disposeListener = ctx.on("approval/request", (request, next) => {
      if (!this.activeSessions.has(String(request.agent.session.id))) return next();
      return Promise.resolve<ApprovalOutcome>("unavailable");
    }, { prepend: true });
  }

  begin(sessionId: string): void {
    this.activeSessions.set(sessionId, (this.activeSessions.get(sessionId) ?? 0) + 1);
  }

  end(sessionId: string): void {
    const count = this.activeSessions.get(sessionId);
    if (count === undefined || count <= 1) {
      this.activeSessions.delete(sessionId);
      return;
    }
    this.activeSessions.set(sessionId, count - 1);
  }

  dispose(): void {
    this.disposeListener();
    this.activeSessions.clear();
  }
}
