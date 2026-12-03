import pg from "pg";
import { afterAll, describe, expect, inject, it } from "vitest";

// What each login may do, compared with a reviewed snapshot. Any new grant, or any grant that disappears, fails
// here until someone reads the difference and updates privileges.snapshot.json on purpose (vitest -u).
const urls = inject("urls");
const db = new pg.Pool({ connectionString: urls.superuser });
afterAll(() => db.end());
const LOGINS = ["cp_web", "cp_admin", "cp_worker", "cp_verifier", "cp_signer"];

describe("privileges", () => {
  it("on tables, views and sequences match the reviewed snapshot", async () => {
    const { rows } = await db.query(
      `select r.rolname as login, c.relname as object, p.privilege
       from pg_class c cross join pg_roles r
       cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) p(privilege)
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m','S','p')
         and r.rolname = any($1) and has_table_privilege(r.oid, c.oid, p.privilege)
       order by 1, 2, 3`,
      [LOGINS],
    );
    const columns = await db.query(
      `select r.rolname as login, c.relname as object, a.attname as col, p.privilege
       from pg_class c join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
       cross join pg_roles r cross join unnest(array['SELECT','INSERT','UPDATE']) p(privilege)
       where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v')
         and r.rolname = any($1) and has_column_privilege(r.oid, c.oid, a.attnum, p.privilege)
         and not has_table_privilege(r.oid, c.oid, p.privilege)
       order by 1, 2, 3, 4`,
      [LOGINS],
    );
    const shape: Record<string, Record<string, string[]>> = {};
    for (const r of rows)
      (shape[r.login] ??= {})[r.object] = [...((shape[r.login] ?? {})[r.object] ?? []), r.privilege];
    for (const r of columns.rows) {
      const key = `${r.object} (columns)`;
      const list = ((shape[r.login] ??= {})[key] ??= []);
      list.push(`${r.privilege} ${r.col}`);
    }
    await expect(JSON.stringify(shape, null, 2)).toMatchFileSnapshot("./privileges.tables.snapshot.json");
  });

  it("on functions match the reviewed snapshot, and nothing runs for PUBLIC", async () => {
    const { rows } = await db.query(
      `select r.rolname as login, p.oid::regprocedure::text as fn
       from pg_proc p cross join pg_roles r
       where p.pronamespace = 'public'::regnamespace and p.prokind = 'f' and r.rolname = any($1)
         and has_function_privilege(r.oid, p.oid, 'execute')
       order by 1, 2`,
      [LOGINS],
    );
    const shape: Record<string, string[]> = {};
    for (const r of rows) (shape[r.login] ??= []).push(r.fn);
    await expect(JSON.stringify(shape, null, 2)).toMatchFileSnapshot("./privileges.functions.snapshot.json");
    const open = await db.query(
      `select p.oid::regprocedure::text fn from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
         and exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) x where x.grantee = 0)`,
    );
    expect(open.rows.map((r) => r.fn)).toEqual([]);
  });

  it("every function that runs with its owner's rights fixes its search path", async () => {
    const { rows } = await db.query(
      `select p.oid::regprocedure::text fn from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prosecdef
         and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) c where c like 'search_path=%')`,
    );
    expect(rows.map((r) => r.fn)).toEqual([]);
  });

  it("no login owns anything, can create objects, or inherits another login's rights", async () => {
    const owned = await db.query(
      `select c.relname from pg_class c join pg_roles r on r.oid = c.relowner
       where c.relnamespace = 'public'::regnamespace and r.rolname = any($1)`,
      [LOGINS],
    );
    expect(owned.rows).toEqual([]);
    const create = await db.query(
      "select rolname from pg_roles where rolname = any($1) and has_schema_privilege(oid, 'public', 'CREATE')",
      [LOGINS],
    );
    expect(create.rows).toEqual([]);
    const flags = await db.query(
      "select rolname from pg_roles where rolname = any($1) and (rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication)",
      [LOGINS],
    );
    expect(flags.rows).toEqual([]);
    const members = await db.query(
      `select r.rolname, g.rolname as member_of from pg_auth_members m join pg_roles r on r.oid = m.member
       join pg_roles g on g.oid = m.roleid where r.rolname = any($1)`,
      [LOGINS],
    );
    expect(members.rows).toEqual([]);
  });
});

describe("guards", () => {
  it("every table's protective triggers match the reviewed snapshot", async () => {
    const { rows } = await db.query(
      `select c.relname as tbl, t.tgname as trigger, p.proname as fn,
              array_to_string(array_remove(array[
                case when t.tgtype & 4 <> 0 then 'INSERT' end, case when t.tgtype & 8 <> 0 then 'DELETE' end,
                case when t.tgtype & 16 <> 0 then 'UPDATE' end, case when t.tgtype & 32 <> 0 then 'TRUNCATE' end], null), ' ') as events
       from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
       where c.relnamespace = 'public'::regnamespace and not t.tgisinternal and t.tgenabled <> 'D'
       order by 1, 2`,
    );
    const shape: Record<string, string[]> = {};
    for (const r of rows) (shape[r.tbl] ??= []).push(`${r.trigger}: ${r.fn} on ${r.events}`);
    await expect(JSON.stringify(shape, null, 2)).toMatchFileSnapshot("./guards.snapshot.json");
  });
});
