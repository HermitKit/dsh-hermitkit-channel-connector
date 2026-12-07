import { chmod, lstat, readdir } from "node:fs/promises";
import { resolve } from "node:path";

async function normalize(path) {
  const stat = await lstat(path);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) {
    await chmod(path, 0o644);
    return;
  }

  await chmod(path, 0o755);
  for (const entry of await readdir(path)) {
    await normalize(resolve(path, entry));
  }
}

for (const target of process.argv.slice(2)) {
  await normalize(resolve(target));
}
