// Restores a backup into a temporary database, proves it complete and untampered, and removes it.
// Usage: npm run db:drill [-- <backup>.dump.json]   (default: the newest manifest in .local/backups)
// Writes the report beside the backup. Keep it: it is the evidence for the RESTORE_DRILL launch item.
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { drill } from "../packages/ops/src/backup.ts";

process.loadEnvFile(".env");
const url = process.env.DATABASE_URL_SUPERUSER;
if (!url) throw new Error("DATABASE_URL_SUPERUSER is not set: a restore needs a superuser");
const newest = (): string | undefined => {
  try {
    const name = readdirSync(".local/backups")
      .filter((f) => f.endsWith(".dump.json"))
      .sort()
      .at(-1);
    return name ? join(".local/backups", name) : undefined;
  } catch {
    return undefined;
  }
};
const manifest = process.argv[2] ?? newest();
if (!manifest) {
  console.error("No backup found in .local/backups. Run npm run db:backup first, or give the path of a manifest.");
  process.exit(1);
}
const report = await drill(url, manifest);
writeFileSync(manifest.replace(/\.dump\.json$/, ".drill.json"), `${JSON.stringify(report, null, 2)}\n`);
for (const c of report.checks) console.log(`${c.ok ? "ok  " : "FAIL"} ${c.check}${c.detail ? ` (${c.detail})` : ""}`);
console.log(report.ok ? `restore drill passed in ${report.seconds} s` : "RESTORE DRILL FAILED");
if (!report.ok) process.exitCode = 1;
