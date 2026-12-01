import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

interface Tx {
  hash: string;
  to: string;
  value: bigint;
  contract: string | null;
  ok: boolean;
  key?: string; // set on payments out of custody
  fee?: bigint;
}
interface SimBlock {
  hash: string;
  parent: string;
  txs: Tx[];
}

/** SIMULATED Ethereum-type chain for development and tests. It has no connection to any real blockchain. */
export class SimulatedChain {
  blocks: SimBlock[] = [];
  readonly chainId: number;
  #pending: Tx[] = [];
  /** What sending costs, taken from custody. */
  networkFee = 0n;
  constructor(chainId: number) {
    this.chainId = chainId;
    this.mine();
  }
  send(
    to: string,
    value: bigint,
    contract: string | null = null,
    ok = true,
    hash = randomBytes(32).toString("hex"),
  ): string {
    this.#pending.push({ hash, to: to.toLowerCase(), value, contract: contract?.toLowerCase() ?? null, ok });
    return hash;
  }
  mine(count = 1): void {
    for (let i = 0; i < count; i++) {
      const parent = this.blocks.at(-1)?.hash ?? "0".repeat(64);
      const hash = createHash("sha256").update(parent).update(randomBytes(16)).digest("hex");
      this.blocks.push({ hash, parent, txs: this.#pending.splice(0) });
    }
  }
  /** Drops the newest blocks, as a reorganization would, and returns their transactions. */
  reorg(depth: number): Tx[] {
    return this.blocks.splice(-depth).flatMap((b) => b.txs);
  }
  /** What custody holds: everything received, less everything paid out and its fees. */
  received(contract: string | null): bigint {
    const unit = contract?.toLowerCase() ?? null;
    let total = 0n;
    for (const t of this.blocks.flatMap((b) => b.txs)) {
      if (t.ok && t.contract === unit) total += t.key ? -t.value : t.value;
      if (t.key && unit === null && t.contract === null) total -= t.fee ?? 0n;
    }
    return total;
  }
  /** Pays out of custody, once per key. Refuses, without sending, when the fee would pass the limit. */
  withdraw(key: string, to: string, amount: bigint, contract: string | null, maxNetworkFee: bigint): object {
    if (this.withdrawal(key)) return this.withdrawal(key) as object;
    const fee = contract === null ? this.networkFee : 0n;
    if (fee > maxNetworkFee) return { state: "REJECTED", error: "network fee above the limit" };
    this.#pending.push({
      hash: randomBytes(32).toString("hex"),
      to: to.toLowerCase(),
      value: amount,
      contract: contract?.toLowerCase() ?? null,
      ok: true,
      key,
      fee,
    });
    return { state: "PENDING" };
  }
  withdrawal(key: string): object | null {
    const mined = this.blocks.flatMap((b) => b.txs).find((t) => t.key === key);
    if (mined) return { state: "BROADCAST", txid: mined.hash, networkFee: String(mined.fee ?? 0n) };
    return this.#pending.some((t) => t.key === key) ? { state: "PENDING" } : null;
  }

  answer(method: string, params: unknown[]): unknown {
    const n = (v: number | bigint) => `0x${v.toString(16)}`;
    const word = (v: bigint) => `0x${v.toString(16).padStart(64, "0")}`;
    if (method === "eth_chainId") return n(this.chainId);
    if (method === "eth_blockNumber") return n(this.blocks.length - 1);
    if (method === "eth_getBlockByNumber") {
      const height = Number(params[0]);
      const b = this.blocks[height];
      if (!b) return null;
      return {
        number: n(height),
        hash: `0x${b.hash}`,
        parentHash: `0x${b.parent}`,
        transactions: b.txs.map((t) => ({
          hash: `0x${t.hash}`,
          to: t.contract ?? t.to,
          value: n(t.contract ? 0n : t.value),
        })),
      };
    }
    if (method === "eth_getTransactionReceipt") {
      for (const b of this.blocks) {
        const t = b.txs.find((x) => `0x${x.hash}` === params[0]);
        if (t) return { blockHash: `0x${b.hash}`, status: t.ok ? "0x1" : "0x0" };
      }
      return null;
    }
    if (method === "eth_getLogs") {
      const wanted = (params[0] as { blockHash?: string }).blockHash;
      const b = this.blocks.find((x) => `0x${x.hash}` === wanted);
      if (!b) return null;
      return b.txs.flatMap((t, i) =>
        t.contract && t.ok
          ? [
              {
                address: t.contract,
                topics: [
                  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
                  word(1n),
                  `0x${t.to.slice(2).padStart(64, "0")}`,
                ],
                data: word(t.value),
                blockHash: `0x${b.hash}`,
                transactionHash: `0x${t.hash}`,
                logIndex: n(i),
                removed: false,
              },
            ]
          : [],
      );
    }
    return null;
  }

  /** JSON-RPC at /, plus /simulate/send and /simulate/mine. Listens on this computer only. */
  listen(port: number): Promise<Server> {
    const server = createServer(async (req, res) => {
      const end = (status: number, body: unknown) =>
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      try {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        const body = raw ? JSON.parse(raw) : {};
        if (req.method !== "POST") return end(405, {});
        if (req.url === "/simulate/send") {
          if (!/^0x[0-9a-fA-F]{40}$/.test(body.to) || !/^\d+$/.test(body.amount))
            return end(400, { error: "to, amount" });
          return end(200, { txid: this.send(body.to, BigInt(body.amount), body.contract ?? null) });
        }
        if (req.url === "/simulate/balance")
          return end(200, { amount: this.received(body.contract ?? null).toString() });
        if (req.url === "/simulate/withdraw") {
          return end(
            200,
            this.withdraw(body.key, body.to, BigInt(body.amount), body.contract, BigInt(body.maxNetworkFee)),
          );
        }
        if (req.url === "/simulate/withdrawal") return end(200, this.withdrawal(body.key) ?? {});
        if (req.url === "/simulate/mine") {
          this.mine(Math.min(Number(body.count ?? 1), 1000));
          return end(200, { height: this.blocks.length - 1 });
        }
        return end(200, { jsonrpc: "2.0", id: body.id, result: this.answer(body.method, body.params ?? []) });
      } catch {
        return end(400, {});
      }
    });
    return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
  }
}
