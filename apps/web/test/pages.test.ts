import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "app", "app");
const pages = globSync("**/page.tsx", { cwd: root });

// Layouts do not re-run on every navigation, so a page must never rely on one for authorization.
it("finds the signed-in pages", () => expect(pages.length).toBeGreaterThanOrEqual(10));
const adminRoot = join(import.meta.dirname, "..", "..", "admin", "app");
const open = /^(login|enroll)\b/;
const adminPages = globSync("**/page.tsx", { cwd: adminRoot }).filter((p) => !open.test(p));
it("finds the administrator pages", () => expect(adminPages.length).toBeGreaterThanOrEqual(11));
for (const page of adminPages) {
  it(`administrator ${page} checks the session itself`, () => {
    expect(readFileSync(join(adminRoot, page), "utf8")).toMatch(/await requireAdmin\(/);
  });
}
for (const page of pages) {
  it(`${page} checks the session itself`, () => {
    expect(readFileSync(join(root, page), "utf8")).toMatch(/await requireSession\(\)/);
  });
}
