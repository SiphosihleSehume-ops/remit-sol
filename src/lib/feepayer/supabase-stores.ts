import type { SupabaseClient } from "@supabase/supabase-js";
import type { Intent, IntentStore, PinRecord, PinStore, RateLimiter } from "./stores";

/** Production stores. See supabase/migrations/*_escrow.sql and *_init.sql. */

export class SupabaseIntentStore implements IntentStore {
  constructor(private db: SupabaseClient) {}

  async create(i: Omit<Intent, "usedAt">) {
    const { error } = await this.db.from("tx_intents").insert({
      id: i.id,
      user_id: i.userId,
      action: i.action,
      message_hash: i.messageHash,
      needs_risk_signer: i.needsRiskSigner,
      ref: i.ref ?? null,
      expires_at: i.expiresAt.toISOString(),
    });
    if (error) throw new Error(`intent insert failed: ${error.message}`);
  }

  async find(userId: string, messageHash: string, now: Date): Promise<Intent | null> {
    const { data, error } = await this.db
      .from("tx_intents")
      .select("id,user_id,action,message_hash,needs_risk_signer,ref,expires_at,used_at")
      .eq("user_id", userId)
      .eq("message_hash", messageHash)
      .is("used_at", null)
      .gt("expires_at", now.toISOString())
      .maybeSingle();
    if (error) throw new Error(`intent lookup failed: ${error.message}`);
    if (!data) return null;
    return {
      id: data.id,
      userId: data.user_id,
      action: data.action,
      messageHash: data.message_hash,
      needsRiskSigner: data.needs_risk_signer,
      ref: data.ref ?? undefined,
      expiresAt: new Date(data.expires_at),
    };
  }

  async consume(id: string): Promise<boolean> {
    const { data, error } = await this.db.rpc("consume_intent", { p_id: id });
    if (error) throw new Error(`intent consume failed: ${error.message}`);
    return data === true;
  }
}

export class SupabaseRateLimiter implements RateLimiter {
  constructor(private db: SupabaseClient) {}
  async hit(key: string, limit: number, windowSeconds: number) {
    const { data, error } = await this.db.rpc("rate_limit_hit", {
      p_key: key,
      p_limit: limit,
      p_window_seconds: windowSeconds,
    });
    if (error) throw new Error(`rate limit failed: ${error.message}`);
    return data === true;
  }
}

export class SupabasePinStore implements PinStore {
  constructor(private db: SupabaseClient) {}

  async get(userId: string): Promise<PinRecord | null> {
    const { data, error } = await this.db
      .from("user_security")
      .select("pin_hash,failed_attempts,locked_until")
      .eq("user_id", userId)
      .maybeSingle();
    if (error) throw new Error(`pin lookup failed: ${error.message}`);
    if (!data) return null;
    return {
      pinHash: data.pin_hash,
      failedAttempts: data.failed_attempts,
      lockedUntil: data.locked_until ? new Date(data.locked_until) : null,
    };
  }

  async recordFailure(userId: string, failedAttempts: number, lockedUntil: Date | null) {
    const { error } = await this.db
      .from("user_security")
      .update({ failed_attempts: failedAttempts, locked_until: lockedUntil?.toISOString() ?? null, updated_at: new Date().toISOString() })
      .eq("user_id", userId);
    if (error) throw new Error(`pin update failed: ${error.message}`);
  }

  async recordSuccess(userId: string) {
    await this.recordFailure(userId, 0, null);
  }

  async setPin(userId: string, pinHash: string) {
    const { error } = await this.db
      .from("user_security")
      .upsert({ user_id: userId, pin_hash: pinHash, failed_attempts: 0, locked_until: null });
    if (error) throw new Error(`pin set failed: ${error.message}`);
  }
}
