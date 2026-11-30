import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";

// OWASP minimum for Argon2id: 19 MiB, 2 iterations, 1 lane. Algorithm 2 is Argon2id.
const ARGON = { algorithm: 2, memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

export const hashPassword = (password: string): Promise<string> => hash(password.normalize("NFKC"), ARGON);

let dummy: Promise<string> | undefined;
/** Does the same work whether or not the account exists. */
export async function checkPassword(stored: string | undefined, password: string): Promise<boolean> {
  dummy ??= hashPassword(randomBytes(16).toString("hex"));
  const ok = await verify(stored ?? (await dummy), password.normalize("NFKC"));
  return ok && stored !== undefined;
}

export const newToken = (): string => randomBytes(32).toString("base64url");
/** Tokens carry 256 random bits, so a plain hash is enough to store them safely. */
export const hashToken = (token: string): Buffer => createHash("sha256").update(token).digest();

/** AES-256-GCM. `context` binds the value to its owner, so it cannot be copied to another row. */
export function encrypt(key: Buffer, context: string, plain: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv).setAAD(Buffer.from(context));
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

export function decrypt(key: Buffer, context: string, data: Buffer): string {
  const d = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12), { authTagLength: 16 })
    .setAAD(Buffer.from(context))
    .setAuthTag(data.subarray(12, 28));
  return Buffer.concat([d.update(data.subarray(28)), d.final()]).toString("utf8");
}

// 16 symbols from 32: 80 random bits.
const ALPHABET = "ABCDEFGHJKMNPQRSTVWXYZ0123456789";
export const newRecoveryCode = (): string =>
  [...randomBytes(16)].map((b, i) => (i === 8 ? "-" : "") + ALPHABET[b % 32]).join("");
export const normalizeRecoveryCode = (code: string): string => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
