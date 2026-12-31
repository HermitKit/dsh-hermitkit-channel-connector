import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { afterEach, expect, it } from "vitest";

const cleanup = [];
afterEach(() => { for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true }); });

function fixture(buffered, completeTurn = true, routing = "groupId?: string;") {
  const root = mkdtempSync(join(tmpdir(), "hermitkit-buffered-release-")); cleanup.push(root);
  const sdkName = "@hermitkit/hermitkit-channel-sdk";
  const sdk = join(root, "node_modules", ...sdkName.split("/")), bin = join(root, "bin"), scripts = join(root, "scripts");
  for (const dir of [join(sdk, "dist"), bin, scripts]) mkdirSync(dir, { recursive: true });
  copyFileSync(new URL("./verify-sdk-release.mjs", import.meta.url), join(scripts, "verify-sdk-release.mjs"));
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { [sdkName]: "1.2.3" } }));
  writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: sdkName, version: "1.2.3" }));
  writeFileSync(join(sdk, "dist/index.d.ts"), "splitHistoryBatches");
  writeFileSync(join(sdk, "dist/client.d.ts"), [
    "source?: string; lastSyncHeartbeatAt; importHistoryMsgs;",
    buffered ? "buffered?: boolean;" : "",
    completeTurn ? "completeTurn(to: string, options: HermitKitCompleteTurnOptions): void;" : "",
    routing,
  ].join("\n"));
  const called = join(root, "npm-called");
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(bin, "npm"), "#!/usr/bin/env node\nrequire('node:fs').writeFileSync(" + JSON.stringify(called) + ",'called');console.log('1.2.3');", { mode: 0o755 });
  return { called, run: () => spawnSync(process.execPath, [join(scripts, "verify-sdk-release.mjs")], {
    cwd: root, encoding: "utf8", env: { ...process.env, PATH: bin + delimiter + process.env.PATH },
  }) };
}

it("rejects SDK releases without buffered streaming before contacting npm", () => {
  const f = fixture(false), result = f.run();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("buffered stream");
  expect(existsSync(f.called)).toBe(false);
});
it("rejects SDK releases without turn completion before contacting npm", () => {
  const f = fixture(true, false), result = f.run();
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("completeTurn");
  expect(existsSync(f.called)).toBe(false);
});
it.each(["", "groupId?: string; getContextToken(to: string): string;", "groupId?: string; setContextToken(to: string, token: string): void;"])(
  "rejects an SDK with incomplete group routing or token caching before contacting npm (%s)", routing => {
    const f = fixture(true, true, routing), result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("groupId");
    expect(existsSync(f.called)).toBe(false);
  },
);
it("accepts a release with buffering, turn completion and per-message group routing", () => {
  const f = fixture(true), result = f.run();
  expect(result.status, result.stderr).toBe(0);
  expect(existsSync(f.called)).toBe(true);
});
