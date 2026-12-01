import { randomBytes, randomUUID } from "node:crypto";
import { creditDeposit } from "@platform/ledger";
import pg from "pg";
import { afterAll, beforeEach, expect, inject, it } from "vitest";
import { observed } from "../../db/test/support.ts";
import {
  latestPrices,
  portfolioHistory,
  refreshFx,
  refreshPrices,
  snapshotPortfolios,
  valuePortfolio,
} from "../src/index.ts";

const urls = inject("urls");
const owner = new pg.Pool({ connectionString: urls.migrate });
const worker = new pg.Pool({ connectionString: urls.worker });
const web = new pg.Pool({ connectionString: urls.web });
afterAll(() => Promise.all([owner, worker, web].map((p) => p.end())));

const now = new Date("2032-06-01T12:00:00Z");
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const reply =
  (body: unknown, status = 200) =>
  async () =>
    new Response(JSON.stringify(body), { status });
const id = async (text: string, params: unknown[]) => (await owner.query(text, params)).rows[0].id as string;
const rates = { base_code: "USD", rates: { EUR: 0.5, GBP: 0.8, NGN: 1500 } };
let user: string;

async function holding(decimals: number, amount: string, priceId: string | null): Promise<string> {
  const tag = randomUUID();
  const asset = await id("insert into assets(symbol,name,active,price_id) values ($1,'T',true,$2) returning id", [
    tag,
    priceId,
  ]);
  const net = await id("insert into networks(code,name) values ($1,'T') returning id", [tag]);
  const unit = await id(
    "insert into asset_networks(asset_id,network_id,decimals,required_confirmations) values ($1,$2,$3,1) returning id",
    [asset, net, decimals],
  );
  const addr = await id(
    "insert into deposit_addresses(user_id,asset_network_id,address) values ($1,$2,$3) returning id",
    [user, unit, tag],
  );
  const event = await id(
    "insert into chain_events(deposit_address_id,asset_network_id,network_id,txid,output_index,amount,confirmations) values ($1,$2,$3,$4,0,$5,1) returning id",
    [addr, unit, net, randomBytes(32).toString("hex"), amount],
  );
  await observed(owner, event);
  await creditDeposit(owner, event);
  return asset;
}

beforeEach(async () => {
  await owner.query("update assets set active = false");
  await owner.query("delete from fx_snapshots");
  user = await id("insert into users(email) values ($1) returning id", [`${randomUUID()}@test.invalid`]);
});

it("values holdings with different decimals exactly, and converts with the stated rate", async () => {
  await holding(8, "150000000", "bitcoin"); // 1.5
  await holding(18, "2000000000000000000", "ether"); // 2
  await refreshPrices(worker, { fetcher: reply({ bitcoin: { usd: 100000 }, ether: { usd: 3000.25 } }), now });
  await refreshFx(worker, { fetcher: reply(rates), now });
  expect(await valuePortfolio(web, user, "EUR", later(1))).toEqual({
    currency: "EUR",
    total: "78000.25",
    unpriced: 0,
    pricedAt: now,
    rateAt: now,
  });
  expect((await valuePortfolio(web, user, "NGN", later(1))).total).toBe("234000750.00");
});
it("shows no total without a usable rate, and an empty portfolio is zero", async () => {
  expect((await valuePortfolio(web, user, "EUR", now)).total).toBeNull();
  await refreshFx(worker, { fetcher: reply(rates), now });
  expect((await valuePortfolio(web, user, "USD", now)).total).toBe("0.00");
  expect((await valuePortfolio(web, user, "USD", later(48 * 60))).total).toBeNull();
});
it("counts holdings without a fresh price instead of guessing", async () => {
  await holding(8, "100000000", "bitcoin");
  await holding(8, "100000000", null);
  await refreshPrices(worker, { fetcher: reply({ bitcoin: { usd: 10 } }), now });
  await refreshFx(worker, { fetcher: reply(rates), now });
  expect(await valuePortfolio(web, user, "USD", now)).toMatchObject({ total: "10.00", unpriced: 1 });
  expect(await valuePortfolio(web, user, "USD", later(60))).toMatchObject({ total: "0.00", unpriced: 2 });
  expect(await latestPrices(web, later(60))).toEqual([]);
});
for (const usd of [0, -1, "5", null, undefined, 1e16, {}]) {
  it(`rejects the price ${JSON.stringify(usd)}`, async () => {
    const asset = await holding(8, "1", "bitcoin");
    const r = await refreshPrices(worker, { fetcher: reply({ bitcoin: { usd } }), now });
    expect(r.stored).toBe(0);
    expect((await owner.query("select 1 from price_snapshots where asset_id = $1", [asset])).rowCount).toBe(0);
  });
}
it("fails cleanly on provider errors and unexpected bases", async () => {
  await holding(8, "1", "bitcoin");
  await expect(refreshPrices(worker, { fetcher: reply({}, 429), now })).rejects.toThrow("429");
  await expect(refreshFx(worker, { fetcher: reply({ ...rates, base_code: "EUR" }), now })).rejects.toThrow("base");
  const bad = await refreshFx(worker, { fetcher: reply({ base_code: "USD", rates: { EUR: 0 } }), now });
  expect(bad.skipped).toEqual(["EUR", "GBP", "NGN"]);
});
it("records one daily snapshot, and none while a holding is unpriced", async () => {
  await holding(8, "100000000", "bitcoin");
  await snapshotPortfolios(worker, now);
  expect(await portfolioHistory(web, user)).toEqual([]);
  await refreshPrices(worker, { fetcher: reply({ bitcoin: { usd: 10 } }), now });
  await snapshotPortfolios(worker, now);
  await refreshPrices(worker, { fetcher: reply({ bitcoin: { usd: 20 } }), now: later(5) });
  await snapshotPortfolios(worker, later(5));
  expect(await portfolioHistory(web, user)).toEqual([{ day: "2032-06-01", usd: 10 }]);
});
it("the customer service cannot write market data", async () => {
  for (const sql of [
    "insert into fx_snapshots values ('EUR',1,'x',now())",
    "insert into price_snapshots values (gen_random_uuid(),1,'x',now())",
    "insert into portfolio_snapshots values (gen_random_uuid(),now(),1)",
  ]) {
    await expect(web.query(sql)).rejects.toThrow(/permission denied/);
  }
});
