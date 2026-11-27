//! remit-sol escrow: ZAR -> NGN remittance orders settled in USDC on Solana
//! Devnet, paid out (simulated NGN) by bonded agents.
//!
//! Funded -> Accepted -> Paid -> Released, with Refunded on timeout and
//! Disputed (Paid -> Disputed -> Released | Refunded by the arbiter).
//! No PINs, phone numbers or phone hashes are ever stored on-chain.

use anchor_lang::prelude::*;

pub mod errors;
pub mod events;
pub mod instructions;
pub mod settle;
pub mod state;

use instructions::*;

declare_id!("ACtjHqptPYYC5cKDijVxrsndRjzD5JcTAZzkQWjLUXqR");

#[program]
pub mod remit_escrow {
    use super::*;

    pub fn initialize_config(ctx: Context<InitializeConfig>, args: InitConfigArgs) -> Result<()> {
        instructions::config::initialize_config(ctx, args)
    }

    pub fn update_config(ctx: Context<AdminOnly>, args: UpdateConfigArgs) -> Result<()> {
        instructions::config::update_config(ctx, args)
    }

    pub fn set_rates(ctx: Context<AdminOnly>, zar_per_usd_micro: u64, ngn_per_zar_micro: u64) -> Result<()> {
        instructions::config::set_rates(ctx, zar_per_usd_micro, ngn_per_zar_micro)
    }

    pub fn register_agent(ctx: Context<RegisterAgent>) -> Result<()> {
        instructions::agent::register_agent(ctx)
    }

    pub fn set_agent_approval(ctx: Context<SetAgentApproval>, approved: bool) -> Result<()> {
        instructions::agent::set_agent_approval(ctx, approved)
    }

    pub fn deposit_bond(ctx: Context<Bond>, amount: u64) -> Result<()> {
        instructions::agent::deposit_bond(ctx, amount)
    }

    pub fn withdraw_bond(ctx: Context<Bond>, amount: u64) -> Result<()> {
        instructions::agent::withdraw_bond(ctx, amount)
    }

    pub fn create_order(ctx: Context<CreateOrder>, args: CreateOrderArgs) -> Result<()> {
        instructions::order::create_order(ctx, args)
    }

    pub fn accept_order(ctx: Context<AcceptOrder>) -> Result<()> {
        instructions::order::accept_order(ctx)
    }

    pub fn mark_paid(ctx: Context<MarkPaid>, proof_hash: [u8; 32]) -> Result<()> {
        instructions::order::mark_paid(ctx, proof_hash)
    }

    pub fn release(ctx: Context<Release>) -> Result<()> {
        instructions::order::release(ctx)
    }

    pub fn refund(ctx: Context<Refund>) -> Result<()> {
        instructions::order::refund(ctx)
    }

    pub fn confirm_receipt(ctx: Context<ConfirmReceipt>) -> Result<()> {
        instructions::dispute::confirm_receipt(ctx)
    }

    pub fn dispute(ctx: Context<OpenDispute>) -> Result<()> {
        instructions::dispute::dispute(ctx)
    }

    pub fn resolve_dispute(ctx: Context<ResolveDispute>, ruling: Ruling) -> Result<()> {
        instructions::dispute::resolve_dispute(ctx, ruling)
    }
}
