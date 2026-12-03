// Backs up the database named in DATABASE_URL_MIGRATE and writes a manifest beside it.
// Usage: npm run db:backup [-- <folder>]   (default .local/backups)
import { mkdirSync } from "node:fs";
import { backup } from "../packages/ops/src/backup.ts";

process.loadEnvFile(".env");
const dir = process.argv[2] ?? ".local/backups";
mkdirSync(dir, { recursive: true });
const url = process.env.DATABASE_URL_MIGRATE;
if (!url) throw new Error("DATABASE_URL_MIGRATE is not set");
const m = await backup(url, dir);
console.log(`backed up ${m.database} to ${dir}/${m.file} (${m.bytes} bytes, sha256 ${m.sha256})`);
if (m.problems.length) {
  console.error("THE LEDGER OR AUDIT LOG DID NOT VERIFY when this backup was taken:", m.problems);
  process.exitCode = 1;
}
