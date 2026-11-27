use anchor_lang::prelude::*;
use anchor_spl::token::Mint;

use crate::errors::EscrowError;
use crate::program::RemitEscrow;
use crate::state::*;

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct InitConfigArgs {
    pub admin: Pubkey,
    pub arbiter: Pubkey,
    pub risk_signer: Pubkey,
    pub fee_payer: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub penalty_bps: u16,
    pub zar_per_usd_micro: u64,
    pub ngn_per_zar_micro: u64,
    pub rate_max_age: i64,
    pub high_value_limit: u64,
    pub accept_window: i64,
    pub pay_window: i64,
    pub dispute_window: i64,
}

#[derive(Accounts)]
pub struct InitializeConfig<'info> {
    #[account(mut)]
    pub upgrade_authority: Signer<'info>,
    #[account(
        init,
        payer = upgrade_authority,
        space = 8 + Config::INIT_SPACE,
        seeds = [CONFIG_SEED],
        bump,
    )]
    pub config: Account<'info, Config>,
    pub mint: Account<'info, Mint>,
    #[account(
        constraint = program.programdata_address()? == Some(program_data.key())
            @ EscrowError::WrongProgramData
    )]
    pub program: Program<'info, RemitEscrow>,
    #[account(
        constraint = program_data.upgrade_authority_address == Some(upgrade_authority.key())
            @ EscrowError::NotUpgradeAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub system_program: Program<'info, System>,
}

pub fn initialize_config(ctx: Context<InitializeConfig>, args: InitConfigArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let config = &mut ctx.accounts.config;
    config.set_inner(Config {
        admin: args.admin,
        arbiter: args.arbiter,
        risk_signer: args.risk_signer,
        fee_payer: args.fee_payer,
        mint: ctx.accounts.mint.key(),
        treasury: args.treasury,
        fee_bps: args.fee_bps,
        penalty_bps: args.penalty_bps,
        zar_per_usd_micro: args.zar_per_usd_micro,
        ngn_per_zar_micro: args.ngn_per_zar_micro,
        rates_updated_at: now,
        rate_max_age: args.rate_max_age,
        high_value_limit: args.high_value_limit,
        accept_window: args.accept_window,
        pay_window: args.pay_window,
        dispute_window: args.dispute_window,
        bump: ctx.bumps.config,
    });
    config.validate()
}

/// Every field optional. The mint is deliberately absent: it is immutable.
#[derive(AnchorSerialize, AnchorDeserialize, Clone, Default)]
pub struct UpdateConfigArgs {
    pub admin: Option<Pubkey>,
    pub arbiter: Option<Pubkey>,
    pub risk_signer: Option<Pubkey>,
    pub fee_payer: Option<Pubkey>,
    pub treasury: Option<Pubkey>,
    pub fee_bps: Option<u16>,
    pub penalty_bps: Option<u16>,
    pub rate_max_age: Option<i64>,
    pub high_value_limit: Option<u64>,
    pub accept_window: Option<i64>,
    pub pay_window: Option<i64>,
    pub dispute_window: Option<i64>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ EscrowError::NotAdmin)]
    pub config: Account<'info, Config>,
}

pub fn update_config(ctx: Context<AdminOnly>, args: UpdateConfigArgs) -> Result<()> {
    let c = &mut ctx.accounts.config;
    if let Some(v) = args.admin { c.admin = v; }
    if let Some(v) = args.arbiter { c.arbiter = v; }
    if let Some(v) = args.risk_signer { c.risk_signer = v; }
    if let Some(v) = args.fee_payer { c.fee_payer = v; }
    if let Some(v) = args.treasury { c.treasury = v; }
    if let Some(v) = args.fee_bps { c.fee_bps = v; }
    if let Some(v) = args.penalty_bps { c.penalty_bps = v; }
    if let Some(v) = args.rate_max_age { c.rate_max_age = v; }
    if let Some(v) = args.high_value_limit { c.high_value_limit = v; }
    if let Some(v) = args.accept_window { c.accept_window = v; }
    if let Some(v) = args.pay_window { c.pay_window = v; }
    if let Some(v) = args.dispute_window { c.dispute_window = v; }
    c.validate()
}

pub fn set_rates(ctx: Context<AdminOnly>, zar_per_usd_micro: u64, ngn_per_zar_micro: u64) -> Result<()> {
    let c = &mut ctx.accounts.config;
    c.zar_per_usd_micro = zar_per_usd_micro;
    c.ngn_per_zar_micro = ngn_per_zar_micro;
    c.rates_updated_at = Clock::get()?.unix_timestamp;
    c.validate()
}
