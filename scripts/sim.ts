// SIMULATED blockchain for local development. It has no connection to any real network.
//   npm run dev:chain                                          serve it on port 8545 (chain ID 1337), a block every 5 seconds
//   npm run dev:send -- <address> <smallest units> [contract]  send a deposit to it
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { SimulatedChain } from "../packages/chain/src/simulator.ts";

const file = resolve(import.meta.dirname, "../.local/sim.json");
const [command, to, amount, contract] = process.argv.slice(2);
if (command === "serve") {
  const chain = new SimulatedChain(Number(process.env.SIM_CHAIN_ID ?? "1337"));
  // Kept between runs. Otherwise every restart would look like a huge reorganization.
  if (existsSync(file)) {
    chain.blocks = JSON.parse(readFileSync(file, "utf8"), (k, v) => (k === "value" || k === "fee" ? BigInt(v) : v));
  }
  mkdirSync(resolve(file, ".."), { recursive: true });
  await chain.listen(8545);
  setInterval(() => {
    chain.mine();
    writeFileSync(
      `${file}.tmp`,
      JSON.stringify(chain.blocks, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
    );
    renameSync(`${file}.tmp`, file);
  }, 5000);
  console.log(`SIMULATED chain ${chain.chainId} at http://127.0.0.1:8545, block ${chain.blocks.length - 1}`);
} else if (command === "send" && to && amount) {
  const r = await fetch("http://127.0.0.1:8545/simulate/send", {
    method: "POST",
    body: JSON.stringify({ to, amount, contract: contract ?? null }),
  });
  console.log(r.status, await r.json());
} else {
  console.error("Usage: node scripts/sim.ts serve | send <address> <smallest units> [contract]");
  process.exitCode = 1;
}
