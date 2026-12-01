// The second, independent observer. It has its own database login and its own node, shares no
// credentials with the worker, and can do nothing except report what it sees on the blockchain.
import { nodeUrls, scanAll } from "@platform/chain";
import { checkEnvironment, need, readAppEnv } from "@platform/http";
import pg from "pg";
import { becomeLeader, loop } from "../../worker/src/worker.ts";

const appEnv = readAppEnv(process.env);
const databaseUrl = need(process.env, "DATABASE_URL_VERIFIER");
const nodes = nodeUrls(process.env, "VERIFIER_RPC_URL_");
if (!nodes.size) throw new Error("Set VERIFIER_RPC_URL_<NETWORK CODE> for at least one network");
const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 });
pool.on("error", (e) => console.error(`verifier: idle connection lost: ${e.message}`));
await checkEnvironment(pool, appEnv);
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
console.log("verifier: started");
const leader = await becomeLeader(databaseUrl, stop.signal, () => process.exit(1), 7101);
if (leader) {
  console.log("verifier: active");
  await loop(pool, { name: "verifier-scan", everyMs: 3_000, run: () => scanAll(pool, nodes) }, stop.signal);
  await leader.end();
}
await pool.end();
