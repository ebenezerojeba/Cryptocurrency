// Vitest fails on Windows when the working directory has a lowercase drive letter, as VS Code
// terminals do, because it then loads two copies of itself. Run it from the canonical path.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";

const real = realpathSync.native(resolve(import.meta.dirname, ".."));
const cwd = real.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const result = spawnSync(process.execPath, [`${cwd}/node_modules/vitest/vitest.mjs`, "run", ...process.argv.slice(2)], {
  cwd,
  stdio: "inherit",
});
process.exitCode = result.status ?? 1;
