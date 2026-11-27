use anchor_lang::prelude::*;

#[event]
pub struct OrderCreated {
    pub order: Pubkey,
    pub sender: Pubkey,
    pub recipient: Pubkey,
    pub amount: u64,
    pub fee: u64,
    pub payout_ngn_kobo: u64,
    pub accept_deadline: i64,
}

#[event]
pub struct OrderAccepted {
    pub order: Pubkey,
    pub agent: Pubkey,
    pub pay_deadline: i64,
}

#[event]
pub struct OrderPaid {
    pub order: Pubkey,
    pub proof_hash: [u8; 32],
    pub dispute_deadline: i64,
}

#[event]
pub struct OrderReleased {
    pub order: Pubkey,
    pub agent: Pubkey,
    pub amount: u64,
    pub fee: u64,
    pub surplus_to_treasury: u64,
}

#[event]
pub struct OrderDisputed {
    pub order: Pubkey,
    pub by: Pubkey,
}

#[event]
pub struct DisputeResolved {
    pub order: Pubkey,
    pub arbiter: Pubkey,
    pub ruling: crate::instructions::Ruling,
}

#[event]
pub struct OrderRefunded {
    pub order: Pubkey,
    pub sender: Pubkey,
    /// Everything returned from the vault (amount + fee + any surplus).
    pub from_vault: u64,
    pub penalty: u64,
}
