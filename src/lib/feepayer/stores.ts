import type { SponsoredAction } from "./policy";

/** A transaction message the server built and is willing to co-sign once. */
export interface Intent {
  id: string;
  userId: string;
  action: SponsoredAction;
  /** sha256 (hex) of the exact message bytes the server compiled. */
  messageHash: string;
  needsRiskSigner: boolean;
  /** Free-form link to the business object, e.g. the quote/transaction row id. */
  ref?: string;
  expiresAt: Date;
  usedAt?: Date;
}

export interface IntentStore {
  create(intent: Omit<Intent, "usedAt">): Promise<void>;
  /** Unused, unexpired intent for this user and message, or null. Does not consume it. */
  find(userId: string, messageHash: string, now: Date): Promise<Intent | null>;
  /** Atomically mark used. Exactly one caller wins; returns false for the rest. */
  consume(id: string, now: Date): Promise<boolean>;
}

/** Returns true if the action is allowed (count within limit for the window). */
export interface RateLimiter {
  hit(key: string, limit: number, windowSeconds: number): Promise<boolean>;
}

export interface PinRecord {
  pinHash: string;
  failedAttempts: number;
  lockedUntil: Date | null;
}

export interface PinStore {
  get(userId: string): Promise<PinRecord | null>;
  recordFailure(userId: string, failedAttempts: number, lockedUntil: Date | null): Promise<void>;
  recordSuccess(userId: string): Promise<void>;
}

// ------------------------------------------------------------ in-memory (tests, local demo)

export class MemoryIntentStore implements IntentStore {
  readonly rows = new Map<string, Intent>();
  async create(intent: Omit<Intent, "usedAt">) {
    this.rows.set(intent.id, { ...intent });
  }
  async find(userId: string, messageHash: string, now: Date) {
    for (const r of this.rows.values()) {
      if (r.userId === userId && r.messageHash === messageHash && !r.usedAt && r.expiresAt > now) return r;
    }
    return null;
  }
  async consume(id: string, now: Date) {
    const r = this.rows.get(id);
    if (!r || r.usedAt || r.expiresAt <= now) return false;
    r.usedAt = now;
    return true;
  }
}

export class MemoryRateLimiter implements RateLimiter {
  private counts = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}
  async hit(key: string, limit: number, windowSeconds: number) {
    const w = Math.floor(this.now() / 1000 / windowSeconds);
    const k = `${key}:${w}`;
    const c = (this.counts.get(k) ?? 0) + 1;
    this.counts.set(k, c);
    return c <= limit;
  }
}

export class MemoryPinStore implements PinStore {
  readonly rows = new Map<string, PinRecord>();
  async get(userId: string) {
    return this.rows.get(userId) ?? null;
  }
  async recordFailure(userId: string, failedAttempts: number, lockedUntil: Date | null) {
    const r = this.rows.get(userId);
    if (r) Object.assign(r, { failedAttempts, lockedUntil });
  }
  async recordSuccess(userId: string) {
    const r = this.rows.get(userId);
    if (r) Object.assign(r, { failedAttempts: 0, lockedUntil: null });
  }
}
