/**
 * PIN hashing and verification with attempt limits.
 *
 * The PIN gates our fee payer's signature. It is NOT enforced on-chain:
 * a user who exports their wallet key could sign directly (paying their own
 * SOL fees). Storage: scrypt(HMAC-SHA256(pepper, pin), per-user salt).
 */
import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from "node:crypto";
import type { PinStore } from "@/lib/feepayer/stores";

const scrypt = (pw: Buffer, salt: Buffer, len: number, opts: ScryptOptions) =>
  new Promise<Buffer>((res, rej) => scryptCb(pw, salt, len, opts, (e, k) => (e ? rej(e) : res(k))));

const PARAMS = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;
export const MAX_ATTEMPTS = 5;
export const LOCK_MINUTES = 15;

/** 4-6 digits; rejects trivially guessable PINs. */
export function validatePinFormat(pin: string): string | null {
  if (!/^\d{4,6}$/.test(pin)) return "PIN must be 4 to 6 digits";
  if (/^(\d)\1+$/.test(pin)) return "PIN cannot be one repeated digit";
  if ("0123456789".includes(pin) || "9876543210".includes(pin)) return "PIN cannot be a simple sequence";
  return null;
}

function peppered(pin: string, pepper: string) {
  return createHmac("sha256", pepper).update(pin).digest();
}

export async function hashPin(pin: string, pepper: string): Promise<string> {
  const err = validatePinFormat(pin);
  if (err) throw new Error(err);
  const salt = randomBytes(16);
  const key = await scrypt(peppered(pin, pepper), salt, KEY_LEN, PARAMS);
  return ["scrypt", PARAMS.N, PARAMS.r, PARAMS.p, salt.toString("base64"), key.toString("base64")].join("$");
}

export async function pinMatches(pin: string, stored: string, pepper: string): Promise<boolean> {
  const [alg, N, r, p, saltB64, keyB64] = stored.split("$");
  if (alg !== "scrypt" || !saltB64 || !keyB64) return false;
  const expected = Buffer.from(keyB64, "base64");
  const key = await scrypt(peppered(pin, pepper), Buffer.from(saltB64, "base64"), expected.length, {
    N: Number(N),
    r: Number(r),
    p: Number(p),
    maxmem: PARAMS.maxmem,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export type PinCheck = "ok" | "wrong" | "locked" | "not_set";

/** Verify with lockout: MAX_ATTEMPTS wrong tries lock the PIN for LOCK_MINUTES. */
export async function verifyPin(
  store: PinStore,
  userId: string,
  pin: string,
  pepper: string,
  now = new Date(),
): Promise<PinCheck> {
  const rec = await store.get(userId);
  if (!rec) return "not_set";
  if (rec.lockedUntil && rec.lockedUntil > now) return "locked";
  if (await pinMatches(pin, rec.pinHash, pepper)) {
    await store.recordSuccess(userId);
    return "ok";
  }
  // A lock that has expired starts a fresh count.
  const prior = rec.lockedUntil && rec.lockedUntil <= now ? 0 : rec.failedAttempts;
  const attempts = prior + 1;
  const lockedUntil = attempts >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCK_MINUTES * 60_000) : null;
  await store.recordFailure(userId, attempts, lockedUntil);
  return lockedUntil ? "locked" : "wrong";
}
