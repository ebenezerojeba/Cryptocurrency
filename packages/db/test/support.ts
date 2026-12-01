import type pg from "pg";

/**
 * Records, as the database owner, what both observers would have seen for a chain event.
 * For tests of other things: the real observers are tested in packages/chain.
 */
export async function observed(
  owner: pg.Pool | pg.Client | pg.PoolClient,
  eventId: string,
  confirmations?: number,
): Promise<void> {
  const { rows } = await owner.query(
    `select e.network_id, e.txid, e.output_index, e.asset_network_id, e.amount::text, e.confirmations, d.address, w.family
     from chain_events e join deposit_addresses d on d.id = e.deposit_address_id join networks w on w.id = e.network_id
     where e.id = $1`,
    [eventId],
  );
  const e = rows[0];
  for (const source of ["cp_worker", "cp_verifier"]) {
    await owner.query(
      `insert into chain_cursors(source, network_id, host, height, tip) values ($1,$2,$1,1000000,1000000) on conflict do nothing`,
      [source, e.network_id],
    );
    await owner.query(
      `insert into chain_observations(source, network_id, txid, output_index, asset_network_id, address_key, amount, height, block_hash)
       values ($1,$2,$3,$4,$5,$6,$7,1000000 - $8 + 1,'test')`,
      [
        source,
        e.network_id,
        e.txid,
        e.output_index,
        e.asset_network_id,
        e.family === "EVM" ? e.address.toLowerCase() : e.address,
        e.amount,
        confirmations ?? e.confirmations,
      ],
    );
  }
}
