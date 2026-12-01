import { base58check } from "@platform/wallet";
import { hex } from "@scure/base";

export type Family = "BITCOIN" | "EVM" | "TRON";
export interface Transfer {
  txid: string; // 64 hex characters, no prefix
  index: number;
  to: string;
  contract: string | null; // null for the network's own coin
  amount: string; // smallest units
}
export interface Block {
  height: number;
  hash: string;
  parent: string;
  transfers: Transfer[];
}
/** Reads one blockchain from one node. Only transfers to `watched` addresses are returned. */
export interface ChainReader {
  readonly host: string;
  /** Throws unless the node really serves the expected network. */
  check(): Promise<void>;
  tip(): Promise<number>;
  block(height: number, watched: ReadonlySet<string>): Promise<Block>;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;
/** Index of a native-coin transfer, kept apart from event log positions in the same transaction. */
const NATIVE = 1_000_000_000;
const TRANSFER = "ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

const strip = (h: string): string => h.replace(/^0x/, "").toLowerCase();
function text(v: unknown, pattern: RegExp, what: string): string {
  if (typeof v !== "string" || !pattern.test(v)) throw new Error(`Node returned an invalid ${what}`);
  return v;
}
const hash = (v: unknown) => strip(text(v, /^(0x)?[0-9a-fA-F]{64}$/, "hash"));
const quantity = (v: unknown) => BigInt(text(v, /^0x[0-9a-fA-F]{1,64}$/, "number"));
const list = (v: unknown): Record<string, unknown>[] => {
  if (!Array.isArray(v)) throw new Error("Node returned an invalid list");
  return v;
};

/** Errors never include the URL: it usually contains an API key. */
function client(url: string, fetcher: Fetch) {
  const call = async (path: string, body: unknown): Promise<unknown> => {
    const u = new URL(url);
    const auth: Record<string, string> =
      u.username || u.password
        ? {
            authorization: `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString("base64")}`,
          }
        : {};
    u.username = "";
    u.password = "";
    let r: Response;
    try {
      r = await fetcher(u.toString().replace(/\/$/, "") + path, {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
        redirect: "error",
      });
    } catch {
      throw new Error("Node could not be reached");
    }
    if (!r.ok) throw new Error(`Node answered ${r.status}`);
    return r.json();
  };
  let id = 0;
  const rpc = async (method: string, params: unknown[] = []): Promise<unknown> => {
    const r = (await call("", { jsonrpc: "2.0", id: ++id, method, params })) as { result?: unknown; error?: unknown };
    if (r?.error || r?.result === undefined || r.result === null) throw new Error(`Node could not answer ${method}`);
    return r.result;
  };
  return { call, rpc };
}

export function evmReader(url: string, chainId: bigint, fetcher: Fetch = fetch): ChainReader {
  const { rpc } = client(url, fetcher);
  return {
    host: new URL(url).host,
    async check() {
      if (quantity(await rpc("eth_chainId")) !== chainId) throw new Error("Node serves a different chain");
    },
    tip: async () => Number(quantity(await rpc("eth_blockNumber"))),
    async block(height, watched) {
      const b = (await rpc("eth_getBlockByNumber", [`0x${height.toString(16)}`, true])) as Record<string, unknown>;
      if (Number(quantity(b.number)) !== height) throw new Error("Node returned the wrong block");
      const blockHash = hash(b.hash);
      const transfers: Transfer[] = [];
      for (const t of list(b.transactions)) {
        if (typeof t.to !== "string" || !watched.has(t.to.toLowerCase()) || quantity(t.value) === 0n) continue;
        // A transaction can be in a block and still have failed.
        const receipt = (await rpc("eth_getTransactionReceipt", [t.hash])) as Record<string, unknown>;
        if (hash(receipt.blockHash) !== blockHash) throw new Error("Receipt belongs to another block");
        if (receipt.status !== "0x1") continue;
        transfers.push({
          txid: hash(t.hash),
          index: NATIVE,
          to: t.to.toLowerCase(),
          contract: null,
          amount: quantity(t.value).toString(),
        });
      }
      // By block hash, so logs cannot come from a different block at the same height.
      for (const l of list(await rpc("eth_getLogs", [{ blockHash: `0x${blockHash}`, topics: [`0x${TRANSFER}`] }]))) {
        const topics = l.topics;
        if (!Array.isArray(topics) || topics.length !== 3 || l.removed === true || typeof topics[2] !== "string")
          continue;
        const padded = strip(topics[2]);
        if (!/^0{24}[0-9a-f]{40}$/.test(padded)) continue;
        const to = `0x${padded.slice(24)}`;
        if (!watched.has(to)) continue;
        if (hash(l.blockHash) !== blockHash) throw new Error("Log belongs to another block");
        const data = text(l.data, /^0x[0-9a-fA-F]{64}$/, "amount");
        if (BigInt(data) === 0n) continue;
        transfers.push({
          txid: hash(l.transactionHash),
          index: Number(quantity(l.logIndex)),
          to,
          contract: text(l.address, /^0x[0-9a-fA-F]{40}$/, "contract").toLowerCase(),
          amount: BigInt(data).toString(),
        });
      }
      return { height, hash: blockHash, parent: hash(b.parentHash), transfers };
    },
  };
}

const BITCOIN_MAIN = "000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f";
/** Exact conversion of a JSON bitcoin amount, via its decimal text. */
export function toSatoshi(value: unknown): bigint {
  const s = typeof value === "number" ? value.toFixed(8) : typeof value === "string" ? value : "";
  const m = /^(\d{1,8})\.(\d{8})$/.exec(s);
  if (!m) throw new Error("Node returned an invalid amount");
  return BigInt(m[1] + (m[2] ?? ""));
}
export function bitcoinReader(url: string, test: boolean, fetcher: Fetch = fetch): ChainReader {
  const { rpc } = client(url, fetcher);
  return {
    host: new URL(url).host,
    async check() {
      if ((hash(await rpc("getblockhash", [0])) === BITCOIN_MAIN) === test)
        throw new Error("Node serves a different chain");
    },
    tip: async () => Number(await rpc("getblockcount")),
    async block(height, watched) {
      const expected = hash(await rpc("getblockhash", [height]));
      const b = (await rpc("getblock", [expected, 2])) as Record<string, unknown>;
      if (hash(b.hash) !== expected || b.height !== height) throw new Error("Node returned the wrong block");
      const transfers: Transfer[] = [];
      for (const t of list(b.tx)) {
        for (const o of list(t.vout)) {
          const to = (o.scriptPubKey as { address?: unknown } | undefined)?.address;
          if (typeof to !== "string" || !watched.has(to)) continue;
          const amount = toSatoshi(o.value);
          if (amount === 0n) continue;
          if (!Number.isSafeInteger(o.n)) throw new Error("Node returned an invalid output");
          transfers.push({ txid: hash(t.txid), index: o.n as number, to, contract: null, amount: amount.toString() });
        }
      }
      return { height, hash: expected, parent: height === 0 ? "0".repeat(64) : hash(b.previousblockhash), transfers };
    },
  };
}

const TRON_MAIN = "00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc";
const tronAddress = (h: string): string => base58check(hex.decode(h));
export function tronReader(url: string, test: boolean, fetcher: Fetch = fetch): ChainReader {
  const { call } = client(url, fetcher);
  type Any = Record<string, never> & { [k: string]: unknown };
  return {
    host: new URL(url).host,
    async check() {
      const g = (await call("/wallet/getblockbynum", { num: 0 })) as Any;
      if ((hash(g.blockID) === TRON_MAIN) === test) throw new Error("Node serves a different chain");
    },
    async tip() {
      const b = (await call("/wallet/getnowblock", {})) as { block_header?: { raw_data?: { number?: unknown } } };
      const n = b.block_header?.raw_data?.number;
      if (!Number.isSafeInteger(n)) throw new Error("Node returned an invalid height");
      return n as number;
    },
    async block(height, watched) {
      const b = (await call("/wallet/getblockbynum", { num: height })) as {
        blockID?: unknown;
        block_header?: { raw_data?: { number?: unknown; parentHash?: unknown } };
        transactions?: {
          txID: unknown;
          ret?: { contractRet?: unknown }[];
          raw_data?: {
            contract?: { type?: unknown; parameter?: { value?: { to_address?: unknown; amount?: unknown } } }[];
          };
        }[];
      };
      const raw = b.block_header?.raw_data;
      if ((raw?.number ?? 0) !== height) throw new Error("Node returned the wrong block");
      const transfers: Transfer[] = [];
      for (const t of b.transactions ?? []) {
        const c = t.raw_data?.contract?.[0];
        if (c?.type !== "TransferContract" || t.ret?.[0]?.contractRet !== "SUCCESS") continue;
        const to = tronAddress(text(c.parameter?.value?.to_address, /^41[0-9a-fA-F]{40}$/, "address").toLowerCase());
        const amount = c.parameter?.value?.amount;
        if (!watched.has(to)) continue;
        if (!Number.isSafeInteger(amount) || (amount as number) <= 0)
          throw new Error("Node returned an invalid amount");
        transfers.push({ txid: hash(t.txID), index: NATIVE, to, contract: null, amount: String(amount) });
      }
      const infos = await call("/wallet/gettransactioninfobyblocknum", { num: height });
      for (const info of Array.isArray(infos) ? infos : []) {
        if (info.blockNumber !== height) throw new Error("Receipt belongs to another block");
        if (info.receipt?.result !== "SUCCESS") continue;
        for (const [i, l] of (info.log ?? []).entries()) {
          if (l.topics?.length !== 3 || strip(String(l.topics[0])) !== TRANSFER) continue;
          const padded = strip(String(l.topics[2]));
          if (!/^[0-9a-f]{64}$/.test(padded)) continue;
          const to = tronAddress(`41${padded.slice(24)}`);
          if (!watched.has(to)) continue;
          const data = text(l.data, /^[0-9a-fA-F]{64}$/, "amount");
          if (BigInt(`0x${data}`) === 0n) continue;
          const contract = tronAddress(`41${text(l.address, /^[0-9a-fA-F]{40}$/, "contract").toLowerCase()}`);
          transfers.push({ txid: hash(info.id), index: i, to, contract, amount: BigInt(`0x${data}`).toString() });
        }
      }
      return { height, hash: hash(b.blockID), parent: hash(raw?.parentHash), transfers };
    },
  };
}

export function readerFor(
  n: { family: Family; chain_id: string | null; is_test: boolean },
  url: string,
  fetcher: Fetch = fetch,
): ChainReader {
  if (n.family === "EVM") return evmReader(url, BigInt(n.chain_id ?? "0"), fetcher);
  return n.family === "BITCOIN" ? bitcoinReader(url, n.is_test, fetcher) : tronReader(url, n.is_test, fetcher);
}
