// The only process that can ask the custody provider to send coins. It has no public port, its own database
// login that can read no table, and is the only place where the provider's signing credentials exist.
import { checkEnvironment, need, readAppEnv } from "@platform/http";
import { followUp, sandboxSigner, sendNext } from "@platform/signing";
import pg from "pg";
import { becomeLeader } from "../../worker/src/worker.ts";

const appEnv = readAppEnv(process.env);
const provider = need(process.env, "CUSTODY_PROVIDER");
if (provider !== "SANDBOX") throw new Error(`No signer exists for CUSTODY_PROVIDER ${provider}`);
const signer = sandboxSigner(appEnv, need(process.env, "CUSTODY_SANDBOX_NODE"));
const databaseUrl = need(process.env, "DATABASE_URL_SIGNER");
const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
pool.on("error", (e) => console.error(`signer: idle connection lost: ${e.message}`));
await checkEnvironment(pool, appEnv);
const stop = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => stop.abort());
console.log("signer: started");
const leader = await becomeLeader(databaseUrl, stop.signal, () => process.exit(1), 7102);
if (leader) {
  console.log("signer: active");
  while (!stop.signal.aborted) {
    try {
      const { failed } = await followUp(pool, signer);
      if (failed) console.error(`signer: ${failed} statuses could not be read`);
      while (!stop.signal.aborted && (await sendNext(pool, signer, appEnv)));
    } catch (e) {
      console.error(`signer: ${e instanceof Error ? e.message : e}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  await leader.end();
}
await pool.end();
