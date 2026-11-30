// First installation only: creates the two founding super administrators and prints their
// one-time enrollment links. Refuses to run once any administrator exists.
// Usage: node scripts/bootstrap-admin.ts first@example.com second@example.com
import pg from "pg";
import { hashToken, newToken } from "../packages/auth/src/crypto.ts";

process.loadEnvFile(".env");
const [first, second] = process.argv.slice(2);
if (!first?.includes("@") || !second?.includes("@")) {
  throw new Error("Usage: node scripts/bootstrap-admin.ts <first email> <second email>");
}
const c = new pg.Client({ connectionString: process.env.DATABASE_URL_MIGRATE });
await c.connect();
try {
  await c.query("begin");
  const { rows } = await c.query("select admin_bootstrap($1, $2) as id", [first, second]);
  const links: string[] = [];
  for (const [i, row] of rows.entries()) {
    const token = newToken();
    await c.query("insert into admin_invites values ($1, $2, null, now() + interval '24 hours')", [
      row.id,
      hashToken(token),
    ]);
    links.push(`${[first, second][i]}: ${process.env.ADMIN_ORIGIN ?? "http://localhost:3001"}/enroll#token=${token}`);
  }
  await c.query("commit");
  console.log(`Give each person only their own link (valid 24 hours):\n${links.join("\n")}`);
} catch (e) {
  await c.query("rollback").catch(() => {});
  throw e;
} finally {
  await c.end();
}
