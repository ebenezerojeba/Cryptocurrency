import { createHash } from "node:crypto";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { base58, bech32, bech32m, hex } from "@scure/base";

export type Family = "BITCOIN" | "EVM" | "TRON";

const sha256 = (b: Uint8Array): Uint8Array => createHash("sha256").update(b).digest();

/** EIP-55: upper and lower case carry the checksum. */
export function toChecksum(address: string): string {
  const plain = address.slice(2).toLowerCase();
  const hash = hex.encode(keccak_256(new TextEncoder().encode(plain)));
  return `0x${[...plain].map((c, i) => (Number.parseInt(hash[i] ?? "0", 16) >= 8 ? c.toUpperCase() : c)).join("")}`;
}

export function base58check(payload: Uint8Array): string {
  const check = sha256(sha256(payload)).slice(0, 4);
  return base58.encode(new Uint8Array([...payload, ...check]));
}
function fromBase58check(text: string): Uint8Array | null {
  try {
    const all = base58.decode(text);
    const body = all.slice(0, -4);
    return base58check(body) === text ? body : null;
  } catch {
    return null;
  }
}

function validBitcoin(address: string, test: boolean): boolean {
  const prefix = test ? "tb" : "bc";
  if (address.toLowerCase().startsWith(`${prefix}1`)) {
    if (address !== address.toLowerCase()) return false;
    for (const codec of [bech32, bech32m]) {
      try {
        const { prefix: p, words } = codec.decode(address as `${string}1${string}`, 90);
        const version = words[0] ?? 99;
        const size = codec.fromWords(words.slice(1)).length;
        // Version 0 uses bech32, later versions bech32m. Mixing them up is how coins get lost.
        if (p !== prefix || version > 16 || (version === 0) !== (codec === bech32)) continue;
        if (version === 0 ? size === 20 || size === 32 : version === 1 ? size === 32 : size >= 2 && size <= 40)
          return true;
      } catch {}
    }
    return false;
  }
  const body = fromBase58check(address);
  return body?.length === 21 && (test ? [0x6f, 0xc4] : [0x00, 0x05]).includes(body[0] ?? -1);
}

/** Full checksum validation. A typo or an address for another network must never pass. */
export function validAddress(family: Family, address: string, test: boolean): boolean {
  if (family === "EVM") return /^0x[0-9a-fA-F]{40}$/.test(address) && toChecksum(address) === address;
  if (family === "BITCOIN") return validBitcoin(address, test);
  const body = fromBase58check(address);
  return body?.length === 21 && body[0] === 0x41;
}
