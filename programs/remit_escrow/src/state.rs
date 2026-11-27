use anchor_lang::prelude::*;

use crate::errors::EscrowError;

pub const CONFIG_SEED: &[u8] = b"config";
pub const AGENT_SEED: &[u8] = b"agent";
pub const BOND_VAULT_SEED: &[u8] = b"bond_vault";
pub const ORDER_SEED: &[u8] = b"order";
pub const VAULT_SEED: &[u8] = b"vault";

pub const BPS_DENOMINATOR: u64 = 10_000;
/// Hard ceiling on the platform fee the admin can set (10%).
pub const MAX_FEE_BPS: u16 = 1_000;
/// Penalty can be at most the whole reserved bond (100% of amount).
pub const MAX_PENALTY_BPS: u16 = 10_000;
/// Rates are fixed-point with 6 decimals ("micro").
pub const RATE_SCALE: u128 = 1_000_000;
/// USDC base units per whole USDC (6 decimals).
pub const USDC_SCALE: u128 = 1_000_000;

/// Global settings. One per program, created only by the upgrade authority.
/// Everything an order depends on is copied onto the order at creation, so
/// changing these never affects orders already open.
#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub arbiter: Pubkey,
    pub risk_signer: Pubkey,
    /// Must co-sign (and pay rent for) every account the program creates.
    pub fee_payer: Pubkey,
    /// Immutable after initialization.
    pub mint: Pubkey,
    /// Owner wallet of the treasury; fees go to its associated token account.
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub penalty_bps: u16,
    /// ZAR per 1 USD(C), 6 decimals. Simulated.
    pub zar_per_usd_micro: u64,
    /// NGN per 1 ZAR, 6 decimals. Simulated.
    pub ngn_per_zar_micro: u64,
    pub rates_updated_at: i64,
    /// Seconds after `rates_updated_at` during which rates are usable.
    pub rate_max_age: i64,
    /// Orders with amount above this (USDC base units) need the risk signer.
    pub high_value_limit: u64,
    pub accept_window: i64,
    pub pay_window: i64,
    pub dispute_window: i64,
    pub bump: u8,
}

impl Config {
    pub fn validate(&self) -> Result<()> {
        require!(self.fee_bps <= MAX_FEE_BPS, EscrowError::FeeTooHigh);
        require!(self.penalty_bps <= MAX_PENALTY_BPS, EscrowError::PenaltyTooHigh);
        require!(
            self.zar_per_usd_micro > 0 && self.ngn_per_zar_micro > 0,
            EscrowError::InvalidRate
        );
        require!(self.rate_max_age > 0, EscrowError::InvalidWindow);
        require!(
            self.accept_window > 0 && self.pay_window > 0 && self.dispute_window > 0,
            EscrowError::InvalidWindow
        );
        require!(self.high_value_limit > 0, EscrowError::InvalidAmount);

        // Separate keys for every privileged role.
        let roles = [self.admin, self.arbiter, self.risk_signer, self.fee_payer];
        for (i, a) in roles.iter().enumerate() {
            require!(*a != Pubkey::default(), EscrowError::InvalidRoleKey);
            for b in roles.iter().skip(i + 1) {
                require!(a != b, EscrowError::RoleKeysNotDistinct);
            }
        }
        require!(self.treasury != Pubkey::default(), EscrowError::InvalidRoleKey);
        Ok(())
    }

    /// True if `key` holds a privileged role. Such keys may not be order parties.
    pub fn is_role_key(&self, key: &Pubkey) -> bool {
        *key == self.admin || *key == self.arbiter || *key == self.risk_signer || *key == self.fee_payer
    }
}

/// A payout agent. Bonds sit in a token account owned by this PDA.
#[account]
#[derive(InitSpace)]
pub struct Agent {
    pub authority: Pubkey,
    pub approved: bool,
    /// Bond the program accounts for (deposits - withdrawals - penalties).
    pub bonded: u64,
    /// Portion of `bonded` locked against accepted, unfinished orders.
    pub reserved: u64,
    pub open_orders: u32,
    pub bump: u8,
    pub vault_bump: u8,
}

impl Agent {
    pub fn available(&self) -> u64 {
        // bonded >= reserved is an invariant; saturate defensively anyway.
        self.bonded.saturating_sub(self.reserved)
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum OrderState {
    Funded,
    Accepted,
    Paid,
    Released,
    Refunded,
    Disputed,
}

#[account]
#[derive(InitSpace)]
pub struct Order {
    pub id: u64,
    pub sender: Pubkey,
    pub recipient: Pubkey,
    /// Agent authority (wallet). Default until accepted.
    pub agent: Pubkey,
    // ---- snapshots taken at creation ----
    pub fee_payer: Pubkey,
    pub mint: Pubkey,
    pub treasury: Pubkey,
    pub amount: u64,
    pub fee: u64,
    pub penalty: u64,
    pub zar_per_usd_micro: u64,
    pub ngn_per_zar_micro: u64,
    /// Simulated NGN the agent must pay out, in kobo.
    pub payout_ngn_kobo: u64,
    pub pay_window: i64,
    pub dispute_window: i64,
    pub high_value: bool,
    // ---- timeline ----
    pub created_at: i64,
    pub accept_deadline: i64,
    pub accepted_at: i64,
    pub pay_deadline: i64,
    pub paid_at: i64,
    pub closed_at: i64,
    /// Sender or recipient who opened the dispute. Default if none.
    pub disputed_by: Pubkey,
    pub disputed_at: i64,
    pub proof_hash: [u8; 32],
    pub state: OrderState,
    pub bump: u8,
    pub vault_bump: u8,
}

impl Order {
    pub fn dispute_deadline(&self) -> Result<i64> {
        self.paid_at
            .checked_add(self.dispute_window)
            .ok_or_else(|| error!(EscrowError::MathOverflow))
    }
}

/// floor(amount * bps / 10_000)
pub fn bps_of(amount: u64, bps: u16) -> Result<u64> {
    let v = (amount as u128)
        .checked_mul(bps as u128)
        .ok_or(EscrowError::MathOverflow)?
        / BPS_DENOMINATOR as u128;
    u64::try_from(v).map_err(|_| error!(EscrowError::MathOverflow))
}

/// USDC base units -> NGN kobo using the two locked rates. Rounds down.
pub fn payout_kobo(amount: u64, zar_per_usd_micro: u64, ngn_per_zar_micro: u64) -> Result<u64> {
    let v = (amount as u128)
        .checked_mul(zar_per_usd_micro as u128)
        .and_then(|x| x.checked_mul(ngn_per_zar_micro as u128))
        .and_then(|x| x.checked_mul(100))
        .ok_or(EscrowError::MathOverflow)?
        / (USDC_SCALE * RATE_SCALE * RATE_SCALE);
    u64::try_from(v).map_err(|_| error!(EscrowError::MathOverflow))
}
