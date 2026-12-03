import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";
import { backup, drill } from "../src/backup.ts";

const urls = inject("urls");
const dir = mkdtempSync(join(tmpdir(), "backup-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const drills = async () => {
  const c = new pg.Client({ connectionString: urls.superuser });
  await c.connect();
  try {
    return (await c.query("select count(*)::int n from pg_database where datname like 'drill\\_%'")).rows[0]
      .n as number;
  } finally {
    await c.end();
  }
};

describe("backups", () => {
  it("restore completely, and the drill proves it", { timeout: 300_000 }, async () => {
    const before = await drills();
    const m = await backup(urls.migrate, dir);
    expect(m.database).toBe("crypto_test");
    expect(m.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(m.problems).toEqual([]);
    expect(m.counts.ledger_transactions).toBeGreaterThanOrEqual(0);
    const report = await drill(urls.superuser, join(dir, `${m.file}.json`));
    expect(report.checks.map((c) => [c.check, c.ok])).toEqual([
      ["the file is the one that was backed up", true],
      ["it restores without errors", true],
      ["both hash chains verify, up to the anchor taken at backup", true],
      ["the latest ledger and audit entries are the ones backed up", true],
      ["every counted table has the same number of rows", true],
      ["the database's guards came back", true],
      ["the temporary copy was removed", true],
    ]);
    expect(report.ok).toBe(true);
    expect(await drills()).toBe(before); // the temporary copy is gone
  });

  it("a backup file that was changed is refused before anything is restored", { timeout: 300_000 }, async () => {
    const m = await backup(urls.migrate, dir);
    appendFileSync(join(dir, m.file), "x");
    const report = await drill(urls.superuser, join(dir, `${m.file}.json`));
    expect(report.ok).toBe(false);
    expect(report.checks).toHaveLength(1);
    expect(report.checks[0]?.ok).toBe(false);
  });

  it("a restore that does not match what was backed up fails the drill", { timeout: 300_000 }, async () => {
    const before = await drills();
    const m = await backup(urls.migrate, dir);
    const path = join(dir, `${m.file}.json`);
    const altered = JSON.parse(readFileSync(path, "utf8"));
    altered.anchor.ledgerHash = "0".repeat(64);
    altered.counts.users += 1;
    altered.triggers += 1;
    writeFileSync(path, JSON.stringify(altered));
    const report = await drill(urls.superuser, path);
    expect(report.ok).toBe(false);
    const failed = report.checks.filter((c) => !c.ok).map((c) => c.check);
    expect(failed).toContain("the latest ledger and audit entries are the ones backed up");
    expect(failed).toContain("every counted table has the same number of rows");
    expect(failed).toContain("the database's guards came back");
    expect(await drills()).toBe(before);
  });
});
