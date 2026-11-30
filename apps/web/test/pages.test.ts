import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const root = join(import.meta.dirname, "..", "app", "app");
const pages = globSync("**/page.tsx", { cwd: root });

// Layouts do not re-run on every navigation, so a page must never rely on one for authorization.
it("finds the signed-in pages", () => expect(pages.length).toBeGreaterThanOrEqual(10));
for (const page of pages) {
  it(`${page} checks the session itself`, () => {
    expect(readFileSync(join(root, page), "utf8")).toMatch(/await requireSession\(\)/);
  });
}
