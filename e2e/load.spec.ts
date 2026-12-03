import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";

// A burst of visitors on the public pages, from many addresses at once. Run on one screen size only: the server is
// the same. Timings are printed for docs/RESILIENCE.md; the budget only catches something badly wrong.
test("200 visitors at once all get their page", async ({ playwright }, info) => {
  test.skip(info.project.name !== "desktop", "the server is the same for every screen size");
  test.setTimeout(180_000);
  const paths = ["/", "/login", "/register", "/help", "/academy", "/transparency"];
  const contexts = await Promise.all(
    Array.from({ length: 20 }, () =>
      playwright.request.newContext({
        baseURL: "http://127.0.0.1:3100",
        extraHTTPHeaders: { "x-forwarded-for": `10.${[...randomBytes(3)].join(".")}` },
      }),
    ),
  );
  // Warm each page once, as a server that has been running would be.
  for (const p of paths) await contexts[0]?.get(p);
  const started = performance.now();
  const timings = await Promise.all(
    Array.from({ length: 200 }, async (_, i) => {
      const t = performance.now();
      const r = await contexts[i % contexts.length]?.get(paths[i % paths.length] ?? "/");
      return { status: r?.status(), ms: performance.now() - t };
    }),
  );
  const total = (performance.now() - started) / 1000;
  const sorted = timings.map((t) => t.ms).sort((a, b) => a - b);
  const p = (q: number) => Math.round(sorted[Math.floor(q * (sorted.length - 1))] ?? 0);
  console.log(
    `RESILIENCE http: 200 requests in ${total.toFixed(1)} s, median ${p(0.5)} ms, p95 ${p(0.95)} ms, max ${p(1)} ms`,
  );
  expect(timings.filter((t) => t.status !== 200)).toEqual([]);
  expect(p(0.95)).toBeLessThan(30_000);
  await Promise.all(contexts.map((c) => c.dispose()));
});
