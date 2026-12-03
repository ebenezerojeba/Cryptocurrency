import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Checks on the source itself, so that what the Phase 11 review found stays true.
const root = resolve(import.meta.dirname, "../../..");
const SKIP = new Set(["node_modules", "generated", ".next", ".next-e2e", "test", "test-results"]);
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}
const sources = [
  ...readdirSync(join(root, "packages")).map((p) => join(root, "packages", p, "src")),
  ...readdirSync(join(root, "apps")).map((p) => join(root, "apps", p)),
]
  .filter((d) => {
    try {
      return statSync(d).isDirectory();
    } catch {
      return false;
    }
  })
  .flatMap((d) => walk(d))
  .map((f) => ({ file: relative(root, f).replaceAll("\\", "/"), text: readFileSync(f, "utf8") }));

describe("source", () => {
  it("is found", () => {
    expect(sources.length).toBeGreaterThan(100);
  });

  it("builds SQL only from parameters and named constants", () => {
    // Every value placed inside SQL text by interpolation. Each was checked in the review to be fixed text from the
    // code itself, never anything a person typed. A new one fails here until it is checked and added.
    const ALLOWED: Record<string, string> = {
      expression: "admin: a database function name and $1..$n placeholders, from code",
      fn: "admin: action(name, n) is always called with a literal database function name",
      placeholders: "admin: $1..$n, generated from a count",
      name: "admin: a fixed CASE expression naming a pause's target",
      columns: "admin: a fixed column list for security alerts",
      source: "ledger: 'ledger' or 'audit'",
      table: "ledger: 'ledger_transactions' or 'audit_logs'",
      text: "withdrawals: a database function call with placeholders, from code",
      SHOWN: "web: a fixed filter hiding retracted announcements",
      counted: "ops: a table name from the fixed COUNTED list",
    };
    const found: string[] = [];
    for (const { file, text } of sources) {
      for (const m of text.matchAll(/\b(?:query|read|list|call)(?:<[^>]*>)?\(\s*`([^`]*)`/g)) {
        for (const x of (m[1] ?? "").matchAll(/\$\{([^}]*)\}/g)) {
          const name = (x[1] ?? "").trim();
          if (!(name in ALLOWED)) found.push(`${file}: \${${name}}`);
        }
      }
    }
    expect(found).toEqual([]);
    // ...and every admin action names its database function literally.
    const admin = sources.find((s) => s.file === "packages/admin/src/index.ts")?.text ?? "";
    const uses = [...admin.matchAll(/\baction<[\s\S]*?>\(\s*([^,)]*)/g)].map((m) => (m[1] ?? "").trim());
    expect(uses.length).toBeGreaterThan(30);
    expect(uses.filter((u) => u !== "fn: string" && !/^"[a-z_]+"$/.test(u))).toEqual([]);
  });

  it("never renders raw HTML or runs strings as code", () => {
    const found = sources
      .filter(({ text }) =>
        /dangerouslySetInnerHTML|\beval\(|new Function\(|\.innerHTML\s*=|document\.write\(/.test(text),
      )
      .map((s) => s.file);
    expect(found).toEqual([]);
  });

  it("every route handler checks who is calling, or is listed as public", () => {
    const routes = sources.filter((s) => /\/route\.ts$/.test(s.file));
    const checks: Record<string, RegExp> = {
      "apps/admin/app/reports/export/route.ts":
        /getSession\(\)[\s\S]*sec-fetch-site|sec-fetch-site[\s\S]*getSession\(\)/,
      "apps/web/app/app/documents/receipt/[kind]/[id]/route.ts": /documentResponse\(/,
      "apps/web/app/app/documents/statement/route.ts": /documentResponse\(/,
      // Public: only stores a referral code in a cookie and redirects to registration.
      "apps/web/app/r/[code]/route.ts": /CODE\.test\(code\)/,
    };
    expect(routes.map((r) => r.file).sort()).toEqual(Object.keys(checks).sort());
    for (const r of routes) expect(checks[r.file]?.test(r.text), r.file).toBe(true);
    // The documents helper itself refuses anyone without a session.
    const documents = sources.find((s) => s.file === "apps/web/lib/documents.ts")?.text ?? "";
    expect(documents).toMatch(/const s = await currentSession\(\);\s*if \(!s\)/);
  });

  it("every server action file is marked as such, and pages do not export actions", () => {
    const actions = sources.filter((s) => /^\s*["']use server["']/.test(s.text)).map((s) => s.file);
    expect(actions.sort()).toEqual(["apps/admin/lib/actions.ts", "apps/web/lib/actions.ts"]);
  });

  it("both sites send the security headers on every response", () => {
    for (const site of ["web", "admin"]) {
      const proxy = sources.find((s) => s.file === `apps/${site}/proxy.ts`)?.text ?? "";
      expect(proxy, site).toMatch(/securityHeaders\(/);
      expect(proxy, site).toMatch(/matcher: \["\/\(\(\?!_next\/static\|_next\/image\|favicon\.ico\)\.\*\)"\]/);
    }
  });
});
