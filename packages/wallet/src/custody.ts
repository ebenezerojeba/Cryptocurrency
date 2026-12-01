import { createHash } from "node:crypto";
import { bech32, hex } from "@scure/base";
import type pg from "pg";
import { base58check, type Family, toChecksum, validAddress } from "./address.ts";

export interface AddressRequest {
  /** The same key must always return the same address, so a retry never creates a second one. */
  key: string;
  vaultRef: string;
  network: string;
  family: Family;
  test: boolean;
}

/** Read-and-receive side only. Signing lives in a separate service with separate credentials (Phase 9). */
export interface CustodyProvider {
  readonly name: string;
  createAddress(request: AddressRequest): Promise<{ address: string; ref: string }>;
  /** What the vault holds, in smallest units. Null when it cannot say: never a guess. */
  balance(pair: { vaultRef: string; network: string; contract: string | null }): Promise<bigint | null>;
}

/** SANDBOX: nobody holds keys to these addresses. Anything sent to them is lost. Test networks only. */
export function sandboxCustody(appEnv: string | undefined, simulator?: string): CustodyProvider {
  if (appEnv !== "development") throw new Error("The custody sandbox is allowed only when APP_ENV=development");
  return {
    name: "SANDBOX",
    async balance({ contract }) {
      if (!simulator) return null;
      const r = await fetch(`${simulator.replace(/\/$/, "")}/simulate/balance`, {
        method: "POST",
        body: JSON.stringify({ contract }),
      });
      const { amount } = (await r.json()) as { amount?: unknown };
      return typeof amount === "string" && /^\d+$/.test(amount) ? BigInt(amount) : null;
    },
    async createAddress(r) {
      if (!r.test) throw new Error("The custody sandbox refuses real networks");
      const digest = createHash("sha256").update(`sandbox|${r.vaultRef}|${r.network}|${r.key}`).digest();
      const body = digest.subarray(0, 20);
      const address =
        r.family === "EVM"
          ? toChecksum(`0x${hex.encode(body)}`)
          : r.family === "TRON"
            ? base58check(new Uint8Array([0x41, ...body]))
            : bech32.encode("tb", [0, ...bech32.toWords(body)]);
      return { address, ref: `sandbox-${digest.toString("hex").slice(0, 16)}` };
    },
  };
}

/** Obtains and records requested deposit addresses (cp_worker). One failure does not block the rest. */
export async function issueAddresses(
  pool: pg.Pool,
  provider: CustodyProvider,
): Promise<{ done: number; failed: number }> {
  const { rows } = await pool.query(
    `select r.id, w.code, w.family, w.is_test, v.external_ref
     from deposit_address_requests r join asset_networks n on n.id = r.asset_network_id
     join networks w on w.id = n.network_id join custody_vaults v on v.id = n.vault_id
     where r.status = 'PENDING' and v.provider = $1 order by r.created_at limit 100`,
    [provider.name],
  );
  const out = { done: 0, failed: 0 };
  for (const r of rows) {
    try {
      const { address, ref } = await provider.createAddress({
        key: r.id,
        vaultRef: r.external_ref,
        network: r.code,
        family: r.family,
        test: r.is_test,
      });
      if (!validAddress(r.family, address, r.is_test)) throw new Error("Custody returned an invalid address");
      await pool.query("select deposit_address_record($1, $2, $3)", [r.id, address, ref]);
      out.done++;
    } catch (e) {
      out.failed++;
      const message = (e instanceof Error ? e.message : String(e)).slice(0, 300);
      await pool.query("update deposit_address_requests set last_error = $2 where id = $1", [r.id, message]);
    }
  }
  return out;
}
