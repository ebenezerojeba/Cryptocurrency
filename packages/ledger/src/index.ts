// Thin typed access to the database posting functions. All rules live in the database,
// so no caller of this package can bypass them. Amounts are bigint in smallest units.

/** Satisfied by a pg Client or Pool, so calls can join a caller's transaction. */
export interface Sql {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface Problem {
  source: "ledger" | "audit" | "anchor";
  problem: string;
  ref: string;
}

/** Chain heads, stored outside the database so that tail deletion can be detected. */
export interface Anchor {
  ledgerSeq: string;
  ledgerHash: string;
  auditSeq: string;
  auditHash: string;
  at: string;
}

export interface AuditEvent {
  actor: { type: "CUSTOMER" | "ADMIN"; id: string } | { type: "SYSTEM" };
  action: string;
  target?: string;
  detail?: Record<string, unknown>;
}

async function scalar(sql: Sql, text: string, params: unknown[]): Promise<string> {
  const { rows } = await sql.query(text, params);
  return String(rows[0]?.v);
}

export const creditDeposit = (sql: Sql, chainEventId: string): Promise<string> =>
  scalar(sql, "select ledger_credit_deposit($1) as v", [chainEventId]);

export const holdForWithdrawal = (
  sql: Sql,
  hold: { key: string; userId: string; assetNetworkId: string; amount: bigint },
): Promise<string> =>
  scalar(sql, "select ledger_hold_withdrawal($1, $2, $3, $4) as v", [
    hold.key,
    hold.userId,
    hold.assetNetworkId,
    hold.amount.toString(),
  ]);

export const releaseHold = (sql: Sql, holdTransactionId: string): Promise<string> =>
  scalar(sql, "select ledger_release_hold($1) as v", [holdTransactionId]);

export const reverseDeposit = (sql: Sql, requestId: string): Promise<string> =>
  scalar(sql, "select ledger_reverse_deposit($1) as v", [requestId]);

export const audit = (sql: Sql, e: AuditEvent): Promise<string> =>
  scalar(sql, "select audit_append($1, $2, $3, $4, $5) as v", [
    e.actor.type,
    e.actor.type === "SYSTEM" ? null : e.actor.id,
    e.action,
    e.target ?? null,
    JSON.stringify(e.detail ?? {}),
  ]);

export async function balances(
  sql: Sql,
  userId: string,
): Promise<{ assetNetworkId: string; kind: string; amount: bigint }[]> {
  const { rows } = await sql.query(
    "select asset_network_id, kind, balance::text from ledger_accounts where user_id = $1 order by 1, 2",
    [userId],
  );
  return rows.map((r) => ({
    assetNetworkId: String(r.asset_network_id),
    kind: String(r.kind),
    amount: BigInt(String(r.balance)),
  }));
}

const HEAD = `
  select coalesce(l.seq, 0)::text ls, coalesce(encode(l.hash, 'hex'), '') lh,
         coalesce(a.seq, 0)::text as as_, coalesce(encode(a.hash, 'hex'), '') ah
  from (select 1) x
  left join lateral (select seq, hash from ledger_transactions order by seq desc limit 1) l on true
  left join lateral (select seq, hash from audit_logs order by seq desc limit 1) a on true`;

export async function takeAnchor(sql: Sql): Promise<Anchor> {
  const r = (await sql.query(HEAD)).rows[0] ?? {};
  return {
    ledgerSeq: String(r.ls),
    ledgerHash: String(r.lh),
    auditSeq: String(r.as_),
    auditHash: String(r.ah),
    at: new Date().toISOString(),
  };
}

/** Empty result means both chains, every balance and every past anchor check out. */
export async function verify(sql: Sql, anchors: Anchor[] = []): Promise<Problem[]> {
  const problems: Problem[] = [];
  for (const source of ["ledger", "audit"] as const) {
    const { rows } = await sql.query(`select problem, ref from ${source}_verify()`);
    problems.push(...rows.map((r) => ({ source, problem: String(r.problem), ref: String(r.ref) })));
  }
  for (const a of anchors) {
    for (const [table, seq, hash] of [
      ["ledger_transactions", a.ledgerSeq, a.ledgerHash],
      ["audit_logs", a.auditSeq, a.auditHash],
    ] as const) {
      if (seq === "0") continue;
      const { rows } = await sql.query(`select encode(hash, 'hex') h from ${table} where seq = $1`, [seq]);
      if (rows[0]?.h !== hash)
        problems.push({ source: "anchor", problem: `${table} no longer matches anchor`, ref: seq });
    }
  }
  return problems;
}
