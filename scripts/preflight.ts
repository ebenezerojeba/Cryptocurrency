// Checks a production settings file before deployment. Prints problems by setting name, never a value.
// Usage: npm run preflight -- path/to/production.env

import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { preflight } from "../packages/ops/src/preflight.ts";

const file = process.argv[2];
if (!file) throw new Error("Give the path of the production settings file");
const r = preflight(parseEnv(readFileSync(file, "utf8")) as Record<string, string>);
for (const p of r.problems) console.log(`- ${p}`);
console.log(r.ok ? "Pre-flight passed." : `Pre-flight FAILED: ${r.problems.length} problem(s).`);
if (!r.ok) process.exitCode = 1;
