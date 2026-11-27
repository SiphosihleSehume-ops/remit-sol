use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{Mint, Token, TokenAccount};

use crate::errors::EscrowError;
use crate::events::*;
use crate::settle::*;
use crate::state::*;

// ---------------------------------------------------------------- confirm_receipt

/// Recipient confirms the NGN arrived: release immediately, no need to wait
/// for the dispute window. Same destinations as `release`.
#[derive(Accounts)]
pub struct ConfirmReceipt<'info> {
    #[account(address = order.recipient @ EscrowError::NotRecipient)]
    pub recipient: Signer<'info>,
    /// Pays rent only if a destination token account must be created.
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [ORDER_SEED, order.sender.as_ref(), &order.id.to_le_bytes()], bump = order.bump)]
    pub order: Account<'info, Order>,
    #[account(mut, seeds = [VAULT_SEED, order.key().as_ref()], bump = order.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(address = order.mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, seeds = [AGENT_SEED, order.agent.as_ref()], bump = agent.bump)]
    pub agent: Account<'info, Agent>,
    /// CHECK: must equal the order's stored agent wallet.
    #[account(address = order.agent @ EscrowError::NotAssignedAgent)]
    pub agent_authority: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = agent_authority,
        associated_token::token_program = token_program,
    )]
    pub agent_token: Account<'info, TokenAccount>,
    /// CHECK: must equal the treasury snapshotted on the order.
    #[account(address = order.treasury)]
    pub treasury: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = treasury,
        associated_token::token_program = token_program,
    )]
    pub treasury_token: Account<'info, TokenAccount>,
    /// CHECK: receives the vault's rent; must equal the order's stored fee payer.
    #[account(mut, address = order.fee_payer @ EscrowError::WrongFeePayer)]
    pub fee_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn confirm_receipt(ctx: Context<ConfirmReceipt>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = ctx.accounts;
    // Paid only: a Disputed order stays locked until the arbiter rules.
    require!(a.order.state == OrderState::Paid, EscrowError::InvalidState);
    release_to_agent(
        ReleaseAccounts {
            order: &mut a.order,
            vault: &a.vault,
            mint: &a.mint,
            agent: &mut a.agent,
            agent_token: a.agent_token.to_account_info(),
            treasury_token: a.treasury_token.to_account_info(),
            fee_payer: a.fee_payer.to_account_info(),
            token_program: a.token_program.to_account_info(),
        },
        now,
    )
}

// ---------------------------------------------------------------- dispute

#[derive(Accounts)]
pub struct OpenDispute<'info> {
    /// Sender or recipient (checked in the handler).
    pub party: Signer<'info>,
    #[account(mut, seeds = [ORDER_SEED, order.sender.as_ref(), &order.id.to_le_bytes()], bump = order.bump)]
    pub order: Account<'info, Order>,
}

pub fn dispute(ctx: Context<OpenDispute>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let who = ctx.accounts.party.key();
    let order = &mut ctx.accounts.order;
    require!(who == order.sender || who == order.recipient, EscrowError::NotOrderParty);
    require!(order.state == OrderState::Paid, EscrowError::InvalidState);
    require!(now <= order.dispute_deadline()?, EscrowError::DisputeWindowClosed);

    order.state = OrderState::Disputed;
    order.disputed_by = who;
    order.disputed_at = now;
    emit!(OrderDisputed { order: order.key(), by: who });
    Ok(())
}

// ---------------------------------------------------------------- resolve_dispute

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, Debug)]
pub enum Ruling {
    /// Agent paid: agent gets amount, treasury gets fee (+ surplus).
    Agent,
    /// Agent did not pay: sender gets amount + fee + penalty (+ surplus).
    Sender,
}

/// Every possible destination is pinned to the order: the agent's ATA and
/// treasury ATA, or the sender's ATA. The arbiter cannot name any other.
/// Accounts are boxed: unboxed, this struct overflows the 4 KiB SBF stack frame.
#[derive(Accounts)]
pub struct ResolveDispute<'info> {
    pub arbiter: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = arbiter @ EscrowError::NotArbiter)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [ORDER_SEED, order.sender.as_ref(), &order.id.to_le_bytes()], bump = order.bump)]
    pub order: Box<Account<'info, Order>>,
    #[account(mut, seeds = [VAULT_SEED, order.key().as_ref()], bump = order.vault_bump)]
    pub vault: Box<Account<'info, TokenAccount>>,
    #[account(address = order.mint @ EscrowError::WrongMint)]
    pub mint: Box<Account<'info, Mint>>,
    #[account(mut, seeds = [AGENT_SEED, order.agent.as_ref()], bump = agent.bump)]
    pub agent: Box<Account<'info, Agent>>,
    #[account(mut, seeds = [BOND_VAULT_SEED, agent.key().as_ref()], bump = agent.vault_bump)]
    pub bond_vault: Box<Account<'info, TokenAccount>>,
    /// CHECK: must equal the order's stored agent wallet.
    #[account(address = order.agent @ EscrowError::NotAssignedAgent)]
    pub agent_authority: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = agent_authority,
        associated_token::token_program = token_program,
    )]
    pub agent_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: must equal the treasury snapshotted on the order.
    #[account(address = order.treasury)]
    pub treasury: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = treasury,
        associated_token::token_program = token_program,
    )]
    pub treasury_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: must equal the order's sender.
    #[account(address = order.sender)]
    pub sender: UncheckedAccount<'info>,
    #[account(
        init_if_needed,
        payer = payer,
        associated_token::mint = mint,
        associated_token::authority = sender,
        associated_token::token_program = token_program,
    )]
    pub sender_token: Box<Account<'info, TokenAccount>>,
    /// CHECK: receives the vault's rent; must equal the order's stored fee payer.
    #[account(mut, address = order.fee_payer @ EscrowError::WrongFeePayer)]
    pub fee_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn resolve_dispute(ctx: Context<ResolveDispute>, ruling: Ruling) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = ctx.accounts;
    let arbiter = a.arbiter.key();
    require!(a.order.state == OrderState::Disputed, EscrowError::InvalidState);
    // The arbiter key can be rotated; it must still not be a party here.
    require!(
        arbiter != a.order.sender && arbiter != a.order.recipient && arbiter != a.order.agent,
        EscrowError::ArbiterIsParty
    );

    match ruling {
        Ruling::Agent => release_to_agent(
            ReleaseAccounts {
                order: &mut a.order,
                vault: &a.vault,
                mint: &a.mint,
                agent: &mut a.agent,
                agent_token: a.agent_token.to_account_info(),
                treasury_token: a.treasury_token.to_account_info(),
                fee_payer: a.fee_payer.to_account_info(),
                token_program: a.token_program.to_account_info(),
            },
            now,
        )?,
        Ruling::Sender => refund_to_sender(
            RefundAccounts {
                order: &mut a.order,
                vault: &a.vault,
                mint: &a.mint,
                sender_token: a.sender_token.to_account_info(),
                fee_payer: a.fee_payer.to_account_info(),
                token_program: a.token_program.to_account_info(),
                agent: Some((&mut a.agent, &a.bond_vault)),
            },
            true,
            now,
        )?,
    }

    emit!(DisputeResolved { order: a.order.key(), arbiter, ruling });
    Ok(())
}
