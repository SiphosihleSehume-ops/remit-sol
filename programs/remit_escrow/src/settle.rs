//! Token movements shared by every instruction that ends an order.
//! Each final path drains the vault completely (sweeping any surplus someone
//! sent to it), closes it with rent going to the order's stored fee payer,
//! and frees the agent's reserved bond.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, CloseAccount, Mint, TokenAccount, TransferChecked};

use crate::errors::EscrowError;
use crate::state::*;

pub fn transfer_signed<'info>(
    token_program: &AccountInfo<'info>,
    from: &AccountInfo<'info>,
    mint: &Account<'info, Mint>,
    to: &AccountInfo<'info>,
    authority: &AccountInfo<'info>,
    signer_seeds: &[&[&[u8]]],
    amount: u64,
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    token::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked {
                from: from.clone(),
                mint: mint.to_account_info(),
                to: to.clone(),
                authority: authority.clone(),
            },
            signer_seeds,
        ),
        amount,
        mint.decimals,
    )
}

pub fn close_vault<'info>(
    token_program: &AccountInfo<'info>,
    vault: &AccountInfo<'info>,
    rent_destination: &AccountInfo<'info>,
    order: &AccountInfo<'info>,
    signer_seeds: &[&[&[u8]]],
) -> Result<()> {
    token::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount {
            account: vault.clone(),
            destination: rent_destination.clone(),
            authority: order.clone(),
        },
        signer_seeds,
    ))
}

/// Order-PDA signer seeds need owned copies of the seed values.
pub struct OrderSeeds {
    sender: Pubkey,
    id: [u8; 8],
    bump: [u8; 1],
}

impl OrderSeeds {
    pub fn new(order: &Order) -> Self {
        Self { sender: order.sender, id: order.id.to_le_bytes(), bump: [order.bump] }
    }
    pub fn seeds(&self) -> [&[u8]; 4] {
        [ORDER_SEED, self.sender.as_ref(), &self.id, &self.bump]
    }
}

pub struct AgentSeeds {
    authority: Pubkey,
    bump: [u8; 1],
}

impl AgentSeeds {
    pub fn new(agent: &Agent) -> Self {
        Self { authority: agent.authority, bump: [agent.bump] }
    }
    pub fn seeds(&self) -> [&[u8]; 3] {
        [AGENT_SEED, self.authority.as_ref(), &self.bump]
    }
}

/// Accounts needed to pay the agent and treasury out of the vault.
pub struct ReleaseAccounts<'a, 'info> {
    pub order: &'a mut Account<'info, Order>,
    pub vault: &'a Account<'info, TokenAccount>,
    pub mint: &'a Account<'info, Mint>,
    pub agent: &'a mut Account<'info, Agent>,
    pub agent_token: AccountInfo<'info>,
    pub treasury_token: AccountInfo<'info>,
    pub fee_payer: AccountInfo<'info>,
    pub token_program: AccountInfo<'info>,
}

/// Agent receives `amount`; treasury receives `fee` plus any surplus.
pub fn release_to_agent(a: ReleaseAccounts, now: i64) -> Result<()> {
    let order_ai = a.order.to_account_info();
    let seeds_owned = OrderSeeds::new(a.order);
    let seeds = seeds_owned.seeds();
    let signer: &[&[&[u8]]] = &[&seeds];

    let amount = a.order.amount;
    let fee = a.order.fee;
    let owed = amount.checked_add(fee).ok_or(EscrowError::MathOverflow)?;
    let balance = a.vault.amount;
    require!(balance >= owed, EscrowError::VaultShortfall);
    let surplus = balance - owed;
    let to_treasury = fee.checked_add(surplus).ok_or(EscrowError::MathOverflow)?;

    let vault_ai = a.vault.to_account_info();
    transfer_signed(&a.token_program, &vault_ai, a.mint, &a.agent_token, &order_ai, signer, amount)?;
    transfer_signed(&a.token_program, &vault_ai, a.mint, &a.treasury_token, &order_ai, signer, to_treasury)?;
    close_vault(&a.token_program, &vault_ai, &a.fee_payer, &order_ai, signer)?;

    unreserve(a.agent, amount)?;
    a.order.state = OrderState::Released;
    a.order.closed_at = now;

    emit!(crate::events::OrderReleased {
        order: a.order.key(),
        agent: a.order.agent,
        amount,
        fee,
        surplus_to_treasury: surplus,
    });
    Ok(())
}

/// Accounts needed to return funds to the sender.
pub struct RefundAccounts<'a, 'info> {
    pub order: &'a mut Account<'info, Order>,
    pub vault: &'a Account<'info, TokenAccount>,
    pub mint: &'a Account<'info, Mint>,
    pub sender_token: AccountInfo<'info>,
    pub fee_payer: AccountInfo<'info>,
    pub token_program: AccountInfo<'info>,
    /// Present only when the order was accepted: (agent, bond vault).
    pub agent: Option<(&'a mut Account<'info, Agent>, &'a Account<'info, TokenAccount>)>,
}

/// Sender receives the whole vault (amount + fee + surplus) and, if
/// `with_penalty`, the order's penalty taken from the agent's bond.
pub fn refund_to_sender(a: RefundAccounts, with_penalty: bool, now: i64) -> Result<()> {
    let order_ai = a.order.to_account_info();
    let seeds_owned = OrderSeeds::new(a.order);
    let seeds = seeds_owned.seeds();
    let signer: &[&[&[u8]]] = &[&seeds];

    let owed = a.order.amount.checked_add(a.order.fee).ok_or(EscrowError::MathOverflow)?;
    let from_vault = a.vault.amount;
    require!(from_vault >= owed, EscrowError::VaultShortfall);

    let vault_ai = a.vault.to_account_info();
    transfer_signed(&a.token_program, &vault_ai, a.mint, &a.sender_token, &order_ai, signer, from_vault)?;
    close_vault(&a.token_program, &vault_ai, &a.fee_payer, &order_ai, signer)?;

    let mut penalty = 0;
    if let Some((agent, bond_vault)) = a.agent {
        if with_penalty {
            penalty = a.order.penalty;
            let agent_ai = agent.to_account_info();
            let aseeds_owned = AgentSeeds::new(agent);
            let aseeds = aseeds_owned.seeds();
            transfer_signed(
                &a.token_program,
                &bond_vault.to_account_info(),
                a.mint,
                &a.sender_token,
                &agent_ai,
                &[&aseeds],
                penalty,
            )?;
            agent.bonded = agent.bonded.checked_sub(penalty).ok_or(EscrowError::MathOverflow)?;
        }
        unreserve(agent, a.order.amount)?;
    }

    a.order.state = OrderState::Refunded;
    a.order.closed_at = now;

    emit!(crate::events::OrderRefunded {
        order: a.order.key(),
        sender: a.order.sender,
        from_vault,
        penalty,
    });
    Ok(())
}

fn unreserve(agent: &mut Agent, amount: u64) -> Result<()> {
    agent.reserved = agent.reserved.checked_sub(amount).ok_or(EscrowError::MathOverflow)?;
    agent.open_orders = agent.open_orders.checked_sub(1).ok_or(EscrowError::MathOverflow)?;
    Ok(())
}
