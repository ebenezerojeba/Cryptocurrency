// Verifies both hash chains against all earlier anchors, then records a new one.
// The anchor file must live outside the database; production uses write-once storage (Phase 12).
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import pg from "pg";
import { type Anchor, takeAnchor, verify } from "../packages/ledger/src/index.ts";

process.loadEnvFile(".env");
const file = process.env.ANCHOR_FILE ?? ".local/anchors.jsonl";
const anchors: Anchor[] = existsSync(file)
  ? readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
  : [];
const client = new pg.Client({ connectionString: process.env.DATABASE_URL_WORKER });
await client.connect();
try {
  const problems = await verify(client, anchors);
  if (problems.length) {
    console.error("VERIFICATION FAILED", problems);
    process.exitCode = 1;
  } else {
    const anchor = await takeAnchor(client);
    appendFileSync(file, `${JSON.stringify(anchor)}\n`);
    console.log("verified; anchored", anchor);
  }
} finally {
  await client.end();
}
