import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";

// The launch gate is shared by every test file, so each test runs in a transaction that is rolled back.
const urls = inject("urls");
const superuser = new pg.Pool({ connectionString: urls.superuser, max: 2 });
afterAll(() => superuser.end());
async function inTransaction(run: (c: pg.PoolClient) => Promise<void>) {
  const c = await superuser.connect();
  try {
    await c.query("begin");
    await run(c);
  } finally {
    await c.query("rollback");
    c.release();
  }
}
const ready = async (c: pg.PoolClient) => (await c.query("select launch_ready() r")).rows[0].r as boolean;
const record = (c: pg.PoolClient, where = "true") =>
  c.query(`update launch_items set evidence = 'TEST ONLY evidence', approved_at = now() where ${where}`);
const refused = async (c: pg.PoolClient, sql: string) => {
  await c.query("savepoint s");
  const error = await c.query(sql).then(
    () => "",
    (e) => String(e.message),
  );
  await c.query("rollback to savepoint s");
  return error;
};

describe("launch gate", () => {
  it("needs all thirteen items, by name", async () => {
    await inTransaction(async (c) => {
      const items = (await c.query("select item from launch_items order by item")).rows.map((r) => r.item);
      expect(items).toEqual([
        "CLEAN_RECONCILIATION",
        "CUSTODY_AGREEMENT",
        "EXTERNAL_SECURITY_REVIEW",
        "INCIDENT_RESPONSE",
        "KYC_AML_PROVIDER",
        "LICENCE_OR_LEGAL_OPINION",
        "MONITORING",
        "OFFSITE_BACKUPS",
        "ON_CALL_ROTA",
        "PRODUCTION_SECRETS",
        "PUBLISHED_TERMS",
        "RESTORE_DRILL",
        "WRITE_ONCE_ANCHORS",
      ]);
      // Other test files may have recorded every item; start from none, inside this rolled-back transaction.
      await c.query("set local session_replication_role = replica");
      await c.query("update launch_items set evidence = null, approved_at = null");
      await c.query("set local session_replication_role = origin");
      expect(await ready(c)).toBe(false);
      for (const item of items) {
        await c.query("savepoint each");
        await record(c, `item <> '${item}'`);
        expect(await ready(c), `all but ${item}`).toBe(false);
        await c.query("rollback to savepoint each");
      }
      await record(c);
      expect(await ready(c)).toBe(true);
      // An extra item does not count, and a missing one blocks, even if removed behind the guard's back.
      await c.query("insert into launch_items (item) values ('SOMETHING_ELSE')");
      expect(await ready(c)).toBe(true);
      await c.query("set local session_replication_role = replica");
      await c.query("delete from launch_items where item = 'RESTORE_DRILL'");
      expect(await ready(c)).toBe(false);
    });
  });
  it("keeps evidence once recorded: newer evidence may replace it, nothing may remove it", async () => {
    await inTransaction(async (c) => {
      await record(c, "item = 'RESTORE_DRILL'");
      for (const sql of [
        "update launch_items set evidence = null, approved_at = null where item = 'RESTORE_DRILL'",
        "update launch_items set approved_at = approved_at - interval '1 day' where item = 'RESTORE_DRILL'",
        "update launch_items set item = 'OTHER' where item = 'RESTORE_DRILL'",
        "delete from launch_items where item = 'RESTORE_DRILL'",
        "delete from launch_items where item = 'MONITORING'",
        "truncate launch_items",
      ]) {
        expect(await refused(c, sql), sql).toMatch(/cannot be removed|append-only/);
      }
      expect(
        await refused(
          c,
          "update launch_items set evidence = 'A later drill, report 2027-01', approved_at = now() + interval '1 second' where item = 'RESTORE_DRILL'",
        ),
      ).toBe("");
    });
  });
});
