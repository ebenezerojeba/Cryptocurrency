import { randomUUID } from "node:crypto";
import { afterAll, expect, inject, it } from "vitest";
import { createDb } from "../src/index.ts";

const urls = inject("urls");
const owner = createDb(urls.migrate);
const web = createDb(urls.web);
afterAll(() => Promise.all([owner.$disconnect(), web.$disconnect()]));

it("the generated client works and is limited by its database role", async () => {
  const email = `${randomUUID()}@test.invalid`;
  const user = await owner.users.create({ data: { email } });
  expect(await web.users.findUnique({ where: { id: user.id } })).toMatchObject({ email, status: "ACTIVE" });
  // Prisma sends column defaults explicitly. The web role may not choose an account status, so this is refused.
  await expect(web.users.create({ data: { email: `x${email}` } })).rejects.toThrow(/denied/);
  await expect(web.ledger_accounts.updateMany({ data: { balance: 1 } })).rejects.toThrow(/denied/);
  await expect(web.audit_logs.findMany()).rejects.toThrow(/denied/);
});
