use anchor_lang::prelude::*;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

use crate::errors::EscrowError;
use crate::settle::{transfer_signed, AgentSeeds};
use crate::state::*;

// cmx0tsgul001u0gl62q6yn9ak APP ID
// App secret: privy_app_secret_4hftpVw1UcukAetopTkAkvk4hGDxErkFcx2eeJumoPdJoh83c89JwFVBrcNoVEPyzg4Sgvsyyibku7NQqKYW6yqk

#[derive(Accounts)]
pub struct RegisterAgent<'info> {
    pub authority: Signer<'info>,
    #[account(mut, address = config.fee_payer @ EscrowError::WrongFeePayer)]
    pub fee_payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(address = config.mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(
        init,
        payer = fee_payer,
        space = 8 + Agent::INIT_SPACE,
        seeds = [AGENT_SEED, authority.key().as_ref()],
        bump,
    )]
    pub agent: Account<'info, Agent>,
    #[account(
        init,
        payer = fee_payer,
        seeds = [BOND_VAULT_SEED, agent.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = agent,
        token::token_program = token_program,
    )]
    pub bond_vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn register_agent(ctx: Context<RegisterAgent>) -> Result<()> {
    let key = ctx.accounts.authority.key();
    require!(!ctx.accounts.config.is_role_key(&key), EscrowError::RoleKeyAsParty);
    ctx.accounts.agent.set_inner(Agent {
        authority: key,
        approved: false,
        bonded: 0,
        reserved: 0,
        open_orders: 0,
        bump: ctx.bumps.agent,
        vault_bump: ctx.bumps.bond_vault,
    });
    Ok(())
}

#[derive(Accounts)]
pub struct SetAgentApproval<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ EscrowError::NotAdmin)]
    pub config: Account<'info, Config>,
    #[account(mut, seeds = [AGENT_SEED, agent.authority.as_ref()], bump = agent.bump)]
    pub agent: Account<'info, Agent>,
}

pub fn set_agent_approval(ctx: Context<SetAgentApproval>, approved: bool) -> Result<()> {
    ctx.accounts.agent.approved = approved;
    Ok(())
}

#[derive(Accounts)]
pub struct Bond<'info> {
    pub authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(address = config.mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [AGENT_SEED, authority.key().as_ref()], bump = agent.bump, has_one = authority)]
    pub agent: Account<'info, Agent>,
    #[account(mut, seeds = [BOND_VAULT_SEED, agent.key().as_ref()], bump = agent.vault_bump)]
    pub bond_vault: Account<'info, TokenAccount>,
    /// Agent's own token account: source for deposits, destination for withdrawals.
    #[account(mut, token::mint = mint, token::authority = authority)]
    pub agent_token: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

pub fn deposit_bond(ctx: Context<Bond>, amount: u64) -> Result<()> {
    require!(amount > 0, EscrowError::InvalidAmount);
    let a = &ctx.accounts;
    token::transfer_checked(
        CpiContext::new(
            a.token_program.key(),
            TransferChecked {
                from: a.agent_token.to_account_info(),
                mint: a.mint.to_account_info(),
                to: a.bond_vault.to_account_info(),
                authority: a.authority.to_account_info(),
            },
        ),
        amount,
        a.mint.decimals,
    )?;
    let agent = &mut ctx.accounts.agent;
    agent.bonded = agent.bonded.checked_add(amount).ok_or(EscrowError::MathOverflow)?;
    Ok(())
}

pub fn withdraw_bond(ctx: Context<Bond>, amount: u64) -> Result<()> {
    require!(amount > 0, EscrowError::InvalidAmount);
    require!(amount <= ctx.accounts.agent.available(), EscrowError::InsufficientBond);

    let a = &ctx.accounts;
    let seeds_owned = AgentSeeds::new(&a.agent);
    let seeds = seeds_owned.seeds();
    transfer_signed(
        &a.token_program.to_account_info(),
        &a.bond_vault.to_account_info(),
        &a.mint,
        &a.agent_token.to_account_info(),
        &a.agent.to_account_info(),
        &[&seeds],
        amount,
    )?;
    let agent = &mut ctx.accounts.agent;
    agent.bonded -= amount; // checked above: amount <= bonded - reserved
    Ok(())
}


