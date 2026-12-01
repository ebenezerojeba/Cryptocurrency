import { randomBytes } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { audit } from "@platform/ledger";
import { hex } from "@scure/base";
import type pg from "pg";
import { toChecksum } from "./address.ts";

export class WalletError extends Error {
  readonly code: "INVALID_ADDRESS" | "UNSUPPORTED_NETWORK" | "INVALID_SIGNATURE" | "EXPIRED" | "IN_USE" | "LIMIT";
  constructor(code: WalletError["code"]) {
    super(code);
    this.code = code;
  }
}

/** The address that produced a personal_sign signature, or null if it is malformed. */
export function recoverSigner(message: string, signature: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null;
  try {
    const bytes = hex.decode(signature.slice(2).toLowerCase());
    const v = bytes[64] ?? 0;
    const recovery = v >= 27 ? v - 27 : v;
    if (recovery !== 0 && recovery !== 1) return null;
    const text = new TextEncoder().encode(message);
    const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${text.length}`);
    const digest = keccak_256(new Uint8Array([...prefix, ...text]));
    const sig = secp256k1.Signature.fromBytes(bytes.slice(0, 64), "compact").addRecoveryBit(recovery);
    if (sig.hasHighS()) return null;
    const point = sig.recoverPublicKey(digest).toBytes(false);
    return `0x${hex.encode(keccak_256(point.slice(1)).slice(12))}`;
  } catch {
    return null;
  }
}

const TTL = 10 * 60_000;
const MAX_WALLETS = 5;

/**
 * Sign-In with Ethereum (EIP-4361). The server writes the whole message, so the customer can only
 * ever sign a statement of ownership for this site: never a transaction or a token permission.
 */
export async function beginWallet(
  pool: pg.Pool,
  input: { userId: string; address: string; chainId: number; origin: string },
  now = new Date(),
): Promise<{ id: string; message: string }> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(input.address)) throw new WalletError("INVALID_ADDRESS");
  if (!Number.isSafeInteger(input.chainId)) throw new WalletError("UNSUPPORTED_NETWORK");
  const net = await pool.query("select 1 from networks where family = 'EVM' and active and chain_id = $1", [
    input.chainId,
  ]);
  if (!net.rowCount) throw new WalletError("UNSUPPORTED_NETWORK");
  const open = await pool.query(
    "select count(*)::int n from wallet_challenges where user_id = $1 and used_at is null and expires_at > $2",
    [input.userId, now],
  );
  if (open.rows[0].n >= 20) throw new WalletError("LIMIT");
  const expires = new Date(now.getTime() + TTL);
  const message = [
    `${new URL(input.origin).host} wants you to sign in with your Ethereum account:`,
    toChecksum(input.address),
    "",
    "Confirm that you own this wallet. This does not move funds or give permission to move them.",
    "",
    `URI: ${input.origin}`,
    "Version: 1",
    `Chain ID: ${input.chainId}`,
    `Nonce: ${randomBytes(16).toString("hex")}`,
    `Issued At: ${now.toISOString()}`,
    `Expiration Time: ${expires.toISOString()}`,
  ].join("\n");
  const { rows } = await pool.query(
    "insert into wallet_challenges(user_id, address, chain_id, message, expires_at) values ($1,$2,$3,$4,$5) returning id",
    [input.userId, input.address.toLowerCase(), input.chainId, message, expires],
  );
  return { id: rows[0].id, message };
}

export async function completeWallet(
  pool: pg.Pool,
  input: { userId: string; challengeId: string; signature: string },
  now = new Date(),
): Promise<string> {
  if (!/^[0-9a-f-]{36}$/.test(input.challengeId)) throw new WalletError("EXPIRED");
  const c = await pool.connect();
  try {
    await c.query("begin");
    // Serializes this customer's attempts, so the wallet limit holds under parallel requests.
    await c.query("select pg_advisory_xact_lock(7200, hashtext($1))", [input.userId]);
    const used = await c.query(
      `update wallet_challenges set used_at = $3
       where id = $1 and user_id = $2 and used_at is null and expires_at > $3 returning address, chain_id, message`,
      [input.challengeId, input.userId, now],
    );
    const ch = used.rows[0];
    if (!ch) throw new WalletError("EXPIRED");
    if (recoverSigner(ch.message, input.signature) !== ch.address) throw new WalletError("INVALID_SIGNATURE");
    const count = await c.query(
      "select count(*)::int n from wallet_connections where user_id = $1 and removed_at is null",
      [input.userId],
    );
    if (count.rows[0].n >= MAX_WALLETS) throw new WalletError("LIMIT");
    const added = await c.query(
      `insert into wallet_connections(user_id, address, chain_id, verified_at) values ($1,$2,$3,$4)
       on conflict (address) where removed_at is null do nothing returning id`,
      [input.userId, ch.address, ch.chain_id, now],
    );
    if (!added.rows[0]) throw new WalletError("IN_USE");
    await audit(c, {
      actor: { type: "CUSTOMER", id: input.userId },
      action: "wallet.connected",
      target: ch.address,
      detail: { chainId: String(ch.chain_id) },
    });
    await c.query(
      `insert into email_outbox(recipient, subject, body, created_at, next_attempt_at)
       select email, 'A wallet was connected', $2, $3, $3 from users where id = $1`,
      [
        input.userId,
        `The wallet ${toChecksum(ch.address)} was connected to your account. This does not move funds. If this was not you, remove it and change your password.`,
        now,
      ],
    );
    await c.query("commit");
    return added.rows[0].id;
  } catch (e) {
    await c.query("rollback").catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

export async function listWallets(pool: pg.Pool, userId: string) {
  const { rows } = await pool.query(
    "select id, address, chain_id, verified_at from wallet_connections where user_id = $1 and removed_at is null order by verified_at",
    [userId],
  );
  return rows.map((r) => ({ ...r, address: toChecksum(r.address) })) as {
    id: string;
    address: string;
    chain_id: string;
    verified_at: Date;
  }[];
}

export async function removeWallet(pool: pg.Pool, userId: string, id: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return;
  const r = await pool.query(
    "update wallet_connections set removed_at = now() where id = $1 and user_id = $2 and removed_at is null returning address",
    [id, userId],
  );
  if (r.rows[0]) {
    await audit(pool, { actor: { type: "CUSTOMER", id: userId }, action: "wallet.removed", target: r.rows[0].address });
  }
}
