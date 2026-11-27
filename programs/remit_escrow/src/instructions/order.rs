use anchor_lang::prelude::*;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

use crate::errors::EscrowError;
use crate::events::*;
use crate::settle::*;
use crate::state::*;

// ---------------------------------------------------------------- create

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct CreateOrderArgs {
    pub order_id: u64,
    pub recipient: Pubkey,
    /// USDC base units the agent will receive. The fee is added on top.
    pub amount: u64,
    pub expected_zar_per_usd_micro: u64,
    pub expected_ngn_per_zar_micro: u64,
    pub expected_fee_bps: u16,
}

#[derive(Accounts)]
#[instruction(args: CreateOrderArgs)]
pub struct CreateOrder<'info> {
    pub sender: Signer<'info>,
    #[account(mut, address = config.fee_payer @ EscrowError::WrongFeePayer)]
    pub fee_payer: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(address = config.mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
    #[account(mut, token::mint = mint, token::authority = sender)]
    pub sender_token: Account<'info, TokenAccount>,
    #[account(
        init,
        payer = fee_payer,
        space = 8 + Order::INIT_SPACE,
        seeds = [ORDER_SEED, sender.key().as_ref(), &args.order_id.to_le_bytes()],
        bump,
    )]
    pub order: Account<'info, Order>,
    #[account(
        init,
        payer = fee_payer,
        seeds = [VAULT_SEED, order.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = order,
        token::token_program = token_program,
    )]
    pub vault: Account<'info, TokenAccount>,
    /// Required (and must match config) when amount > high_value_limit.
    /// Off-chain, it co-signs only after a fresh second factor.
    pub risk_signer: Option<Signer<'info>>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

pub fn create_order(ctx: Context<CreateOrder>, args: CreateOrderArgs) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let cfg = &ctx.accounts.config;
    let sender = ctx.accounts.sender.key();

    require!(args.amount > 0, EscrowError::InvalidAmount);
    require!(
        args.recipient != Pubkey::default() && args.recipient != sender,
        EscrowError::InvalidRecipient
    );
    require!(
        !cfg.is_role_key(&sender) && !cfg.is_role_key(&args.recipient),
        EscrowError::RoleKeyAsParty
    );

    // Rates: fresh, and exactly what the sender was quoted.
    let rate_expiry = cfg.rates_updated_at.checked_add(cfg.rate_max_age).ok_or(EscrowError::MathOverflow)?;
    require!(now <= rate_expiry, EscrowError::StaleRate);
    require!(
        args.expected_zar_per_usd_micro == cfg.zar_per_usd_micro
            && args.expected_ngn_per_zar_micro == cfg.ngn_per_zar_micro,
        EscrowError::RateMismatch
    );
    require!(args.expected_fee_bps == cfg.fee_bps, EscrowError::FeeMismatch);

    // A provided risk signer must always be the configured one.
    if let Some(rs) = &ctx.accounts.risk_signer {
        require_keys_eq!(rs.key(), cfg.risk_signer, EscrowError::WrongRiskSigner);
    }
    let high_value = args.amount > cfg.high_value_limit;
    require!(!high_value || ctx.accounts.risk_signer.is_some(), EscrowError::RiskSignerRequired);

    let fee = bps_of(args.amount, cfg.fee_bps)?;
    let penalty = bps_of(args.amount, cfg.penalty_bps)?;
    let total = args.amount.checked_add(fee).ok_or(EscrowError::MathOverflow)?;
    let payout = payout_kobo(args.amount, cfg.zar_per_usd_micro, cfg.ngn_per_zar_micro)?;
    let accept_deadline = now.checked_add(cfg.accept_window).ok_or(EscrowError::MathOverflow)?;

    let a = &ctx.accounts;
    token::transfer_checked(
        CpiContext::new(
            a.token_program.key(),
            TransferChecked {
                from: a.sender_token.to_account_info(),
                mint: a.mint.to_account_info(),
                to: a.vault.to_account_info(),
                authority: a.sender.to_account_info(),
            },
        ),
        total,
        a.mint.decimals,
    )?;

    let order_key = ctx.accounts.order.key();
    let cfg = &ctx.accounts.config;
    ctx.accounts.order.set_inner(Order {
        id: args.order_id,
        sender,
        recipient: args.recipient,
        agent: Pubkey::default(),
        fee_payer: cfg.fee_payer,
        mint: cfg.mint,
        treasury: cfg.treasury,
        amount: args.amount,
        fee,
        penalty,
        zar_per_usd_micro: cfg.zar_per_usd_micro,
        ngn_per_zar_micro: cfg.ngn_per_zar_micro,
        payout_ngn_kobo: payout,
        pay_window: cfg.pay_window,
        dispute_window: cfg.dispute_window,
        high_value,
        created_at: now,
        accept_deadline,
        accepted_at: 0,
        pay_deadline: 0,
        paid_at: 0,
        closed_at: 0,
        disputed_by: Pubkey::default(),
        disputed_at: 0,
        proof_hash: [0; 32],
        state: OrderState::Funded,
        bump: ctx.bumps.order,
        vault_bump: ctx.bumps.vault,
    });

    emit!(OrderCreated {
        order: order_key,
        sender,
        recipient: args.recipient,
        amount: args.amount,
        fee,
        payout_ngn_kobo: payout,
        accept_deadline,
    });
    Ok(())
}

// ---------------------------------------------------------------- accept

#[derive(Accounts)]
pub struct AcceptOrder<'info> {
    pub agent_authority: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Account<'info, Config>,
    #[account(
        mut,
        seeds = [AGENT_SEED, agent_authority.key().as_ref()],
        bump = agent.bump,
        constraint = agent.authority == agent_authority.key() @ EscrowError::NotAssignedAgent,
    )]
    pub agent: Account<'info, Agent>,
    #[account(mut, seeds = [ORDER_SEED, order.sender.as_ref(), &order.id.to_le_bytes()], bump = order.bump)]
    pub order: Account<'info, Order>,
}

pub fn accept_order(ctx: Context<AcceptOrder>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let who = ctx.accounts.agent_authority.key();
    let order = &mut ctx.accounts.order;
    let agent = &mut ctx.accounts.agent;

    require!(order.state == OrderState::Funded, EscrowError::InvalidState);
    require!(now <= order.accept_deadline, EscrowError::DeadlinePassed);
    require!(agent.approved, EscrowError::AgentNotApproved);
    require!(who != order.sender && who != order.recipient, EscrowError::AgentIsParty);
    require!(!ctx.accounts.config.is_role_key(&who), EscrowError::RoleKeyAsParty);
    require!(agent.available() >= order.amount, EscrowError::InsufficientBond);

    agent.reserved = agent.reserved.checked_add(order.amount).ok_or(EscrowError::MathOverflow)?;
    agent.open_orders = agent.open_orders.checked_add(1).ok_or(EscrowError::MathOverflow)?;

    order.agent = who;
    order.accepted_at = now;
    order.pay_deadline = now.checked_add(order.pay_window).ok_or(EscrowError::MathOverflow)?;
    order.state = OrderState::Accepted;

    emit!(OrderAccepted { order: order.key(), agent: who, pay_deadline: order.pay_deadline });
    Ok(())
}

// ---------------------------------------------------------------- mark_paid

#[derive(Accounts)]
pub struct MarkPaid<'info> {
    pub agent_authority: Signer<'info>,
    #[account(
        mut,
        seeds = [ORDER_SEED, order.sender.as_ref(), &order.id.to_le_bytes()],
        bump = order.bump,
        constraint = order.agent == agent_authority.key() @ EscrowError::NotAssignedAgent,
    )]
    pub order: Account<'info, Order>,
}

pub fn mark_paid(ctx: Context<MarkPaid>, proof_hash: [u8; 32]) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let order = &mut ctx.accounts.order;
    require!(order.state == OrderState::Accepted, EscrowError::InvalidState);
    require!(now <= order.pay_deadline, EscrowError::DeadlinePassed);
    require!(proof_hash != [0u8; 32], EscrowError::EmptyProof);

    order.proof_hash = proof_hash;
    order.paid_at = now;
    order.state = OrderState::Paid;

    emit!(OrderPaid { order: order.key(), proof_hash, dispute_deadline: order.dispute_deadline()? });
    Ok(())
}

// ---------------------------------------------------------------- release (permissionless)

#[derive(Accounts)]
pub struct Release<'info> {
    /// Anyone. Pays rent only if a destination token account must be created.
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

pub fn release(ctx: Context<Release>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = ctx.accounts;
    // Paid only: never Disputed.
    require!(a.order.state == OrderState::Paid, EscrowError::InvalidState);
    require!(now > a.order.dispute_deadline()?, EscrowError::DisputeWindowOpen);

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

// ---------------------------------------------------------------- refund (permissionless)

#[derive(Accounts)]
pub struct Refund<'info> {
    #[account(mut)]
    pub payer: Signer<'info>,
    #[account(mut, seeds = [ORDER_SEED, order.sender.as_ref(), &order.id.to_le_bytes()], bump = order.bump)]
    pub order: Account<'info, Order>,
    #[account(mut, seeds = [VAULT_SEED, order.key().as_ref()], bump = order.vault_bump)]
    pub vault: Account<'info, TokenAccount>,
    #[account(address = order.mint @ EscrowError::WrongMint)]
    pub mint: Account<'info, Mint>,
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
    pub sender_token: Account<'info, TokenAccount>,
    /// Required when the order was accepted (penalty + bond release).
    #[account(mut, seeds = [AGENT_SEED, order.agent.as_ref()], bump = agent.bump)]
    pub agent: Option<Account<'info, Agent>>,
    /// Checked in the handler against the agent's bond-vault PDA.
    #[account(mut)]
    pub bond_vault: Option<Account<'info, TokenAccount>>,
    /// CHECK: receives the vault's rent; must equal the order's stored fee payer.
    #[account(mut, address = order.fee_payer @ EscrowError::WrongFeePayer)]
    pub fee_payer: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

pub fn refund(ctx: Context<Refund>) -> Result<()> {
    let now = Clock::get()?.unix_timestamp;
    let a = ctx.accounts;

    let (with_agent, with_penalty) = match a.order.state {
        OrderState::Funded => {
            require!(now > a.order.accept_deadline, EscrowError::DeadlineNotReached);
            (false, false)
        }
        OrderState::Accepted => {
            require!(now > a.order.pay_deadline, EscrowError::DeadlineNotReached);
            (true, true)
        }
        _ => return err!(EscrowError::InvalidState),
    };

    let agent = if with_agent {
        match (a.agent.as_mut(), a.bond_vault.as_ref()) {
            (Some(agent), Some(bv)) => {
                let expected = Pubkey::create_program_address(
                    &[BOND_VAULT_SEED, agent.key().as_ref(), &[agent.vault_bump]],
                    &crate::ID,
                )
                .map_err(|_| error!(EscrowError::WrongBondVault))?;
                require_keys_eq!(bv.key(), expected, EscrowError::WrongBondVault);
                Some((agent, bv))
            }
            _ => return err!(EscrowError::AgentAccountsRequired),
        }
    } else {
        None
    };

    refund_to_sender(
        RefundAccounts {
            order: &mut a.order,
            vault: &a.vault,
            mint: &a.mint,
            sender_token: a.sender_token.to_account_info(),
            fee_payer: a.fee_payer.to_account_info(),
            token_program: a.token_program.to_account_info(),
            agent,
        },
        with_penalty,
        now,
    )
}
