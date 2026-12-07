import type { Context } from "@deepseek-ai/cordis";
import { scopeOf } from "@deepseek-ai/dsh-scope";
import type {} from "@deepseek-ai/dsh-tools";

/**
 * Some model/provider combinations emit the conventional Claude-style
 * `Bash` name even when DSH exposes its native tool as `bash`. DSH resolves
 * tool names case-sensitively, so install a scoped compatibility alias on
 * agents owned by this connector.
 */
export function installToolCompatibilityAliases(ctx: Context): void {
  const scope = scopeOf(ctx);
  if (ctx.tools.get("Bash", scope) !== undefined) return;
  const bash = ctx.tools.get("bash", scope);
  if (bash === undefined) return;

  ctx.tools.register({
    ...bash,
    name: "Bash",
  });
}
