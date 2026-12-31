import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const packageJson = JSON.parse(
  await readFile(new URL("../package.json", import.meta.url), "utf8"),
);
const sdkName = "@hermitkit/hermitkit-channel-sdk";
const sdkVersion = packageJson.dependencies?.[sdkName];

if (typeof sdkVersion !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(sdkVersion)) {
  throw new Error(`${sdkName} must use an exact published version; received ${String(sdkVersion)}`);
}

const require = createRequire(import.meta.url);
const sdkRoot = dirname(require.resolve(`${sdkName}/package.json`));
const installed = JSON.parse(await readFile(join(sdkRoot, "package.json"), "utf8"));
if (installed.name !== sdkName || installed.version !== sdkVersion) throw new Error(`Expected installed ${sdkName}@${sdkVersion}`);
const clientTypes = await readFile(join(sdkRoot, "dist/client.d.ts"), "utf8");
if (!/buffered\?:\s*boolean/.test(clientTypes)) {
  throw new Error(`${sdkName}@${sdkVersion} 缺少 buffered stream。请在 package.json 中指定支持该接口的已发布 SDK 版本。`);
}
if (!/\bcompleteTurn\s*\(/.test(clientTypes)) {
  throw new Error(`${sdkName}@${sdkVersion} 缺少 completeTurn。请在 package.json 中指定支持该接口的已发布 SDK 版本。`);
}

if (!/\bgroupId\?:\s*string/.test(clientTypes) || /\b(?:getContextToken|setContextToken)\s*\(/.test(clientTypes)) {
  throw new Error(`${sdkName}@${sdkVersion} 需要支持 groupId 透传并移除 context_token 缓存。`);
}

const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const result = spawnSync(npmCommand, ["view", `${sdkName}@${sdkVersion}`, "version"], {
  stdio: "inherit",
});

if (result.error) throw result.error;
if (result.status !== 0) process.exit(result.status ?? 1);
