import type pg from "pg";
import { type ChainReader, type Family, readerFor } from "./reader.ts";

export interface Network {
  id: string;
  code: string;
  family: Family;
  chain_id: string | null;
  is_test: boolean;
}

/**
 * Reads new blocks from one node and records them under this process's own database login.
 * Used unchanged by the worker and the verifier, each with a different login and node.
 */
export async function scanNetwork(
  db: pg.Pool,
  network: Network,
  reader: ChainReader,
  maxBlocks = 50,
): Promise<{ blocks: number; undone: number }> {
  await reader.check();
  const tip = await reader.tip();
  const me = (await db.query("select session_user::text as me")).rows[0].me as string;
  const cursor = async () =>
    (
      await db.query(
        `select c.height, b.hash from chain_cursors c
         left join chain_blocks b using (source, network_id, height) where c.source = $1 and c.network_id = $2`,
        [me, network.id],
      )
    ).rows[0] as { height: string; hash: string } | undefined;
  const result = { blocks: 0, undone: 0 };
  let at = await cursor();
  // Start a little behind the tip. Deposits older than the first scan need manual review.
  const first = at ? undefined : Math.max(0, tip - 20);

  while (at && result.undone < 1000) {
    const height = Number(at.height);
    const onChain = height <= tip ? await reader.block(height, new Set()) : undefined;
    if (onChain?.hash === at.hash) break;
    // A node that is merely behind must not look like a reorganization.
    if (!onChain && result.undone === 0) return result;
    await db.query("select chain_undo_block($1)", [network.id]);
    result.undone++;
    at = await cursor();
  }

  for (let i = 0; i < maxBlocks; i++) {
    const height = at ? Number(at.height) + 1 : (first ?? 0);
    if (height > tip) break;
    // Read after the previous block is stored, so an address issued meanwhile is already watched.
    const { rows } = await db.query("select address_key from address_owners where network_id = $1", [network.id]);
    const b = await reader.block(height, new Set(rows.map((r) => r.address_key)));
    if (at && b.parent !== at.hash) break; // reorganized while reading; the next pass undoes it
    await db.query("select chain_observe($1,$2,$3,$4,$5,$6,$7)", [
      network.id,
      reader.host,
      height,
      b.hash,
      b.parent,
      tip,
      JSON.stringify(b.transfers),
    ]);
    result.blocks++;
    at = { height: String(height), hash: b.hash };
  }
  await db.query("select chain_tip($1,$2,$3)", [network.id, reader.host, tip]);
  return result;
}

/** Settings such as RPC_URL_ETHEREUM, one per network code. */
export function nodeUrls(env: Record<string, string | undefined>, prefix: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [name, url] of Object.entries(env)) {
    if (name.startsWith(prefix) && url) out.set(name.slice(prefix.length), url);
  }
  return out;
}

/** Scans every active network. A network without a node is reported, never silently skipped. */
export async function scanAll(db: pg.Pool, nodes: Map<string, string>): Promise<void> {
  const { rows } = await db.query(
    "select id, code, family, chain_id::text, is_test from networks where active order by code",
  );
  const problems: string[] = [];
  for (const n of rows as Network[]) {
    const url = nodes.get(n.code);
    if (!url) {
      problems.push(`${n.code}: no node configured`);
      continue;
    }
    try {
      await scanNetwork(db, n, readerFor(n, url));
    } catch (e) {
      problems.push(`${n.code}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
  if (problems.length) throw new Error(problems.join("; "));
}

export interface AmlProvider {
  readonly name: string;
  /** Flags such as SANCTIONS or MIXER. An empty list means nothing was found. */
  screen(deposit: { txid: string; network: string; amount: string }): Promise<string[]>;
}
/** SANDBOX: screens nothing. Development only. Amounts ending in 13 are flagged, to try the review screens. */
export function sandboxAml(appEnv: string | undefined): AmlProvider {
  if (appEnv !== "development") throw new Error("The screening sandbox is allowed only when APP_ENV=development");
  return { name: "SANDBOX", screen: async (d) => (d.amount.endsWith("13") ? ["SANDBOX_FLAG"] : []) };
}

/** Collects new deposits and moves each one as far as the evidence allows (cp_worker). */
export async function processDeposits(db: pg.Pool, aml: AmlProvider | undefined): Promise<{ failed: number }> {
  await db.query("select deposits_collect()");
  const { rows } = await db.query(
    `select d.id, d.txid, d.amount::text, w.code from deposits d join networks w on w.id = d.network_id
     where d.status not in ('CREDITED', 'FAILED') or (d.status = 'CREDITED' and d.updated_at > now() - interval '30 days')
     order by d.created_at`,
  );
  let failed = 0;
  for (const d of rows) {
    try {
      const status = (await db.query("select deposit_advance($1) as s", [d.id])).rows[0].s;
      if (status !== "CONFIRMED") continue;
      if (!aml) {
        failed++; // confirmed, but nobody can screen it
        continue;
      }
      const flags = await aml.screen({ txid: d.txid, network: d.code, amount: d.amount });
      await db.query("select deposit_screened($1,$2,$3)", [d.id, aml.name, [...new Set(flags)].sort()]);
      await db.query("select deposit_advance($1)", [d.id]);
    } catch (e) {
      failed++;
      console.error(`deposit ${d.id}: ${e instanceof Error ? e.message : "failed"}`);
    }
  }
  return { failed };
}

/** Compares the books with custody for every pair that has a vault (cp_worker). */
export async function reconcileAll(
  db: pg.Pool,
  balance: (pair: { vaultRef: string; network: string; contract: string | null }) => Promise<bigint | null>,
): Promise<string[]> {
  const { rows } = await db.query(
    `select n.id, s.symbol, w.code, n.contract_address, v.external_ref from asset_networks n
     join assets s on s.id = n.asset_id join networks w on w.id = n.network_id
     join custody_vaults v on v.id = n.vault_id order by s.symbol, w.code`,
  );
  const bad: string[] = [];
  for (const r of rows) {
    let held: bigint | null = null;
    try {
      held = await balance({ vaultRef: r.external_ref, network: r.code, contract: r.contract_address });
    } catch {}
    const status = (await db.query("select reconcile($1,$2) as s", [r.id, held?.toString() ?? null])).rows[0].s;
    if (status !== "OK") bad.push(`${r.symbol} on ${r.code}: ${status}`);
  }
  return bad;
}
