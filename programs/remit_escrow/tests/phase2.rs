//! Phase 2: confirm_receipt, dispute, resolve_dispute, risk signer.
mod common;

use anchor_lang::prelude::Pubkey;
use common::*;
use remit_escrow::errors::EscrowError as E;
use remit_escrow::instructions::{Ruling, UpdateConfigArgs};
use remit_escrow::state::OrderState;
use solana_keypair::Keypair;
use solana_signer::Signer;

const AMOUNT: u64 = 100 * USDC;
const FEE: u64 = 2 * USDC;
const PENALTY: u64 = 10 * USDC;
const BOND: u64 = 200 * USDC;

struct Paid {
    sender: Party,
    recipient: Party,
    agent: Party,
    order: Pubkey,
}

/// Order that reached Paid with a bonded agent.
fn paid_order(env: &mut Env, id: u64) -> Paid {
    let agent = env.bonded_agent(BOND);
    let (sender, recipient, order) = env.funded_order(id, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    Paid { sender, recipient, agent, order }
}

fn confirm(env: &mut Env, signer: &Keypair, order: &Pubkey) -> litesvm::types::TransactionResult {
    let ix = env.ix_confirm_receipt(&signer.pubkey(), &env.fee_payer.pubkey(), order);
    env.send_as(&[ix], signer)
}

fn open_dispute(env: &mut Env, signer: &Keypair, order: &Pubkey) -> litesvm::types::TransactionResult {
    let ix = env.ix_dispute(&signer.pubkey(), order);
    env.send_as(&[ix], signer)
}

fn resolve(env: &mut Env, arbiter: &Keypair, order: &Pubkey, ruling: Ruling) -> litesvm::types::TransactionResult {
    let accts = env.resolve_accounts(&arbiter.pubkey(), &env.fee_payer.pubkey(), order);
    let ix = env.ix_resolve(accts, ruling);
    env.send_as(&[ix], arbiter)
}

// ================================================================ confirm_receipt

#[test]
fn confirm_receipt_releases_immediately() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let vault = vault_pda(&p.order);
    let vault_rent = env.lamports(&vault);
    let fp = env.fee_payer.pubkey();
    let fp_before = env.lamports(&fp);

    // Still inside the dispute window: no waiting needed. A third party pays
    // the tx fee and the missing treasury ATA, so the stored fee payer's
    // balance moves by exactly the vault rent.
    let relayer = env.stranger();
    let ix = env.ix_confirm_receipt(&p.recipient.key(), &relayer.pubkey(), &p.order);
    assert_ok(&env.send(&[ix], &relayer, &[&p.recipient.kp]));

    assert_eq!(env.balance(&ata(&p.agent.key(), &env.mint)), AMOUNT);
    assert_eq!(env.balance(&ata(&env.treasury.pubkey(), &env.mint)), FEE);
    assert!(!env.exists(&vault));
    assert_eq!(env.lamports(&fp), fp_before + vault_rent, "vault rent back to stored fee payer");
    assert_eq!(env.order(&p.order).state, OrderState::Released);
    let a = env.agent(&p.agent.key());
    assert_eq!((a.reserved, a.open_orders, a.bonded), (0, 0, BOND));

    // No double release via confirm, release or refund.
    assert_failed(&confirm(&mut env, &p.recipient.kp, &p.order));
    env.warp(DISPUTE_WINDOW + PAY_WINDOW + ACCEPT_WINDOW);
    assert_failed(&env.release(&p.order));
    assert_failed(&env.refund(&p.order));
    assert_eq!(env.balance(&ata(&p.agent.key(), &env.mint)), AMOUNT);
}

#[test]
fn confirm_receipt_only_by_recipient() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let stranger = env.new_user();
    for kp in [&p.sender.kp, &p.agent.kp, &stranger.kp] {
        assert_err(&confirm(&mut env, kp, &p.order), code(E::NotRecipient));
    }
    assert_eq!(env.order(&p.order).state, OrderState::Paid);
}

#[test]
fn confirm_receipt_requires_paid_state() {
    let mut env = env();
    let agent = env.bonded_agent(BOND);
    let (_, recipient, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_err(&confirm(&mut env, &recipient.kp, &order), code(E::InvalidState));
}

// ================================================================ dispute

#[test]
fn sender_or_recipient_can_dispute_within_window() {
    let mut env = env();
    let p1 = paid_order(&mut env, 1);
    let p2 = paid_order(&mut env, 2);

    assert_ok(&open_dispute(&mut env, &p1.sender.kp, &p1.order));
    let o = env.order(&p1.order);
    assert_eq!((o.state, o.disputed_by, o.disputed_at), (OrderState::Disputed, p1.sender.key(), env.now()));

    let paid_at = env.order(&p2.order).paid_at;
    env.set_time(paid_at + DISPUTE_WINDOW); // last second: allowed
    assert_ok(&open_dispute(&mut env, &p2.recipient.kp, &p2.order));
    assert_eq!(env.order(&p2.order).disputed_by, p2.recipient.key());

    // Already disputed.
    assert_err(&open_dispute(&mut env, &p2.sender.kp, &p2.order), code(E::InvalidState));
}

#[test]
fn dispute_after_window_rejected_and_release_allowed() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let paid_at = env.order(&p.order).paid_at;
    env.set_time(paid_at + DISPUTE_WINDOW + 1);
    assert_err(&open_dispute(&mut env, &p.recipient.kp, &p.order), code(E::DisputeWindowClosed));
    assert_ok(&env.release(&p.order));
}

#[test]
fn dispute_wrong_signer_or_state() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let stranger = env.new_user();
    let arbiter = env.arbiter.insecure_clone();
    for kp in [&p.agent.kp, &stranger.kp, &arbiter] {
        assert_err(&open_dispute(&mut env, kp, &p.order), code(E::NotOrderParty));
    }

    // Only from Paid: not from Funded or Accepted.
    let agent = env.bonded_agent(BOND);
    let (sender, _, order) = env.funded_order(9, AMOUNT);
    assert_err(&open_dispute(&mut env, &sender.kp, &order), code(E::InvalidState));
    assert_ok(&env.accept(&agent, &order));
    assert_err(&open_dispute(&mut env, &sender.kp, &order), code(E::InvalidState));
}

#[test]
fn unresolved_dispute_stays_locked() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    assert_ok(&open_dispute(&mut env, &p.recipient.kp, &p.order));
    env.warp(100 * (DISPUTE_WINDOW + PAY_WINDOW + ACCEPT_WINDOW));

    assert_err(&env.release(&p.order), code(E::InvalidState));
    assert_err(&confirm(&mut env, &p.recipient.kp, &p.order), code(E::InvalidState));
    assert_err(&env.refund(&p.order), code(E::InvalidState));

    assert_eq!(env.balance(&vault_pda(&p.order)), AMOUNT + FEE);
    let a = env.agent(&p.agent.key());
    assert_eq!(a.reserved, AMOUNT);
    // Bond stays reserved while the dispute is open.
    let ix = env.ix_withdraw_bond(&p.agent.key(), BOND - AMOUNT + 1);
    assert_err(&env.send_as(&[ix], &p.agent.kp), code(E::InsufficientBond));
    assert_eq!(env.order(&p.order).state, OrderState::Disputed);
}

// ================================================================ resolve_dispute

#[test]
fn arbiter_rules_for_agent() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    assert_ok(&open_dispute(&mut env, &p.sender.kp, &p.order));
    let arbiter = env.arbiter.insecure_clone();
    assert_ok(&resolve(&mut env, &arbiter, &p.order, Ruling::Agent));

    assert_eq!(env.balance(&ata(&p.agent.key(), &env.mint)), AMOUNT);
    assert_eq!(env.balance(&ata(&env.treasury.pubkey(), &env.mint)), FEE);
    assert_eq!(env.order(&p.order).state, OrderState::Released);
    let a = env.agent(&p.agent.key());
    assert_eq!((a.bonded, a.reserved, a.open_orders), (BOND, 0, 0));
    assert!(!env.exists(&vault_pda(&p.order)));

    // No second resolution, release or refund.
    assert_failed(&resolve(&mut env, &arbiter, &p.order, Ruling::Sender));
    assert_failed(&env.release(&p.order));
    assert_failed(&env.refund(&p.order));
    assert_eq!(env.balance(&ata(&p.agent.key(), &env.mint)), AMOUNT);
}

#[test]
fn arbiter_rules_for_sender_with_penalty() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let sender_ata = ata(&p.sender.key(), &env.mint);
    let start = env.balance(&sender_ata);
    assert_ok(&open_dispute(&mut env, &p.recipient.kp, &p.order));
    let arbiter = env.arbiter.insecure_clone();
    assert_ok(&resolve(&mut env, &arbiter, &p.order, Ruling::Sender));

    assert_eq!(env.balance(&sender_ata), start + AMOUNT + FEE + PENALTY);
    assert_eq!(env.balance(&bond_vault_pda(&p.agent.key())), BOND - PENALTY);
    assert_eq!(env.balance(&ata(&env.treasury.pubkey(), &env.mint)), 0);
    assert_eq!(env.balance(&ata(&p.agent.key(), &env.mint)), 0);
    assert_eq!(env.order(&p.order).state, OrderState::Refunded);
    let a = env.agent(&p.agent.key());
    assert_eq!((a.bonded, a.reserved, a.open_orders), (BOND - PENALTY, 0, 0));
    // Freed bond withdrawable.
    let ix = env.ix_withdraw_bond(&p.agent.key(), BOND - PENALTY);
    assert_ok(&env.send_as(&[ix], &p.agent.kp));
}

#[test]
fn resolve_sweeps_surplus_to_the_winner() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let griefer = env.new_user();
    let g = env.fund(&griefer.key(), 4 * USDC);
    let ix = env.ix_spl_transfer(&g, &vault_pda(&p.order), &griefer.key(), 4 * USDC);
    assert_ok(&env.send_as(&[ix], &griefer.kp));

    let start = env.balance(&ata(&p.sender.key(), &env.mint));
    assert_ok(&open_dispute(&mut env, &p.sender.kp, &p.order));
    let arbiter = env.arbiter.insecure_clone();
    assert_ok(&resolve(&mut env, &arbiter, &p.order, Ruling::Sender));
    assert_eq!(env.balance(&ata(&p.sender.key(), &env.mint)), start + AMOUNT + FEE + PENALTY + 4 * USDC);
    assert!(!env.exists(&vault_pda(&p.order)));
}

#[test]
fn only_arbiter_resolves_and_only_disputed_orders() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let arbiter = env.arbiter.insecure_clone();
    // Not disputed yet.
    assert_err(&resolve(&mut env, &arbiter, &p.order, Ruling::Agent), code(E::InvalidState));

    assert_ok(&open_dispute(&mut env, &p.sender.kp, &p.order));
    let admin = env.admin.insecure_clone();
    let stranger = env.new_user();
    for kp in [&admin, &p.sender.kp, &p.recipient.kp, &p.agent.kp, &stranger.kp] {
        assert_err(&resolve(&mut env, kp, &p.order, Ruling::Sender), code(E::NotArbiter));
    }
    assert_eq!(env.order(&p.order).state, OrderState::Disputed);
}

#[test]
fn resolve_destinations_are_pinned_to_the_order() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    let other_agent = env.bonded_agent(BOND);
    assert_ok(&open_dispute(&mut env, &p.sender.kp, &p.order));
    let arbiter = env.arbiter.insecure_clone();
    let attacker = env.new_user();
    env.fund(&attacker.key(), 0);
    let fp = env.fee_payer.pubkey();
    let mint = env.mint;

    let cases: Vec<(Box<dyn Fn(&mut remit_escrow::accounts::ResolveDispute)>, Option<u32>)> = vec![
        (Box::new(|a| a.sender_token = ata(&attacker.key(), &mint)), None),
        (Box::new(|a| { a.sender = attacker.key(); a.sender_token = ata(&attacker.key(), &mint); }), Some(ANCHOR_ERR_CONSTRAINT_ADDRESS)),
        (Box::new(|a| a.agent_token = ata(&attacker.key(), &mint)), None),
        (Box::new(|a| { a.treasury = attacker.key(); a.treasury_token = ata(&attacker.key(), &mint); }), Some(ANCHOR_ERR_CONSTRAINT_ADDRESS)),
        (Box::new(|a| a.bond_vault = bond_vault_pda(&other_agent.key())), Some(ANCHOR_ERR_CONSTRAINT_SEEDS)),
        (Box::new(|a| a.fee_payer = attacker.key()), Some(code(E::WrongFeePayer))),
    ];
    for (tamper, expected) in cases {
        for ruling in [Ruling::Sender, Ruling::Agent] {
            let mut accts = env.resolve_accounts(&arbiter.pubkey(), &fp, &p.order);
            tamper(&mut accts);
            let ix = env.ix_resolve(accts, ruling);
            let res = env.send_as(&[ix], &arbiter);
            match expected {
                Some(c) => assert_err(&res, c),
                None => assert_failed(&res),
            }
        }
    }
    assert_eq!(env.balance(&ata(&attacker.key(), &mint)), 0);
    assert_eq!(env.balance(&bond_vault_pda(&other_agent.key())), BOND);
    assert_ok(&resolve(&mut env, &arbiter, &p.order, Ruling::Agent));
}

#[test]
fn arbiter_cannot_rule_on_an_order_it_is_party_to() {
    let mut env = env();
    let p = paid_order(&mut env, 1);
    assert_ok(&open_dispute(&mut env, &p.sender.kp, &p.order));
    // Admin rotates the arbiter to the order's recipient key.
    let admin = env.admin.insecure_clone();
    let ix = env.ix_update_config(&admin.pubkey(), UpdateConfigArgs { arbiter: Some(p.recipient.key()), ..Default::default() });
    assert_ok(&env.send(&[ix], &admin, &[]));
    assert_err(&resolve(&mut env, &p.recipient.kp, &p.order, Ruling::Sender), code(E::ArbiterIsParty));

    // A rotated, independent arbiter can rule; the old one no longer can.
    let new_arbiter = Keypair::new();
    let ix = env.ix_update_config(&admin.pubkey(), UpdateConfigArgs { arbiter: Some(new_arbiter.pubkey()), ..Default::default() });
    assert_ok(&env.send(&[ix], &admin, &[]));
    let old = env.arbiter.insecure_clone();
    assert_err(&resolve(&mut env, &old, &p.order, Ruling::Sender), code(E::NotArbiter));
    assert_ok(&resolve(&mut env, &new_arbiter, &p.order, Ruling::Sender));
}

// ================================================================ risk signer

#[test]
fn high_value_order_needs_the_configured_risk_signer() {
    let mut env = env();
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 10_000 * USDC);
    let big = HIGH_VALUE_LIMIT + 1;
    let fee_payer = env.fee_payer.insecure_clone();

    // Missing.
    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), big));
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::RiskSignerRequired));

    // Wrong key (it signs, but is not the configured risk signer).
    let impostor = Keypair::new();
    let ix = env.ix_create_order_risk(&sender.key(), env.order_args(1, &r.key(), big), Some(impostor.pubkey()));
    assert_err(&env.send(&[ix], &fee_payer, &[&sender.kp, &impostor]), code(E::WrongRiskSigner));

    // Correct.
    let risk = env.risk_signer.insecure_clone();
    let ix = env.ix_create_order_risk(&sender.key(), env.order_args(1, &r.key(), big), Some(risk.pubkey()));
    assert_ok(&env.send(&[ix], &fee_payer, &[&sender.kp, &risk]));
    let o = env.order(&order_pda(&sender.key(), 1));
    assert!(o.high_value);
    assert_eq!(env.balance(&vault_pda(&order_pda(&sender.key(), 1))), big + big * 2 / 100);

    // At the limit: no risk signer needed, not flagged.
    let ix = env.ix_create_order(&sender.key(), env.order_args(2, &r.key(), HIGH_VALUE_LIMIT));
    assert_ok(&env.send_as(&[ix], &sender.kp));
    assert!(!env.order(&order_pda(&sender.key(), 2)).high_value);

    // Even below the limit, a supplied risk signer must be the real one.
    let ix = env.ix_create_order_risk(&sender.key(), env.order_args(3, &r.key(), AMOUNT), Some(impostor.pubkey()));
    assert_err(&env.send(&[ix], &fee_payer, &[&sender.kp, &impostor]), code(E::WrongRiskSigner));
}

#[test]
fn rotated_risk_signer_replaces_the_old_one() {
    let mut env = env();
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 10_000 * USDC);
    let big = HIGH_VALUE_LIMIT * 2;
    let admin = env.admin.insecure_clone();
    let new_risk = Keypair::new();
    let ix = env.ix_update_config(&admin.pubkey(), UpdateConfigArgs { risk_signer: Some(new_risk.pubkey()), ..Default::default() });
    assert_ok(&env.send(&[ix], &admin, &[]));

    let fee_payer = env.fee_payer.insecure_clone();
    let old = env.risk_signer.insecure_clone();
    let ix = env.ix_create_order_risk(&sender.key(), env.order_args(1, &r.key(), big), Some(old.pubkey()));
    assert_err(&env.send(&[ix], &fee_payer, &[&sender.kp, &old]), code(E::WrongRiskSigner));
    let ix = env.ix_create_order_risk(&sender.key(), env.order_args(1, &r.key(), big), Some(new_risk.pubkey()));
    assert_ok(&env.send(&[ix], &fee_payer, &[&sender.kp, &new_risk]));
}

#[test]
fn high_value_order_completes_full_lifecycle() {
    let mut env = env();
    let big = HIGH_VALUE_LIMIT * 2; // 1000 USDC
    let agent = env.bonded_agent(big);
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 10_000 * USDC);
    let fee_payer = env.fee_payer.insecure_clone();
    let risk = env.risk_signer.insecure_clone();
    let ix = env.ix_create_order_risk(&sender.key(), env.order_args(1, &r.key(), big), Some(risk.pubkey()));
    assert_ok(&env.send(&[ix], &fee_payer, &[&sender.kp, &risk]));
    let order = order_pda(&sender.key(), 1);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    assert_ok(&confirm(&mut env, &r.kp, &order));
    assert_eq!(env.balance(&ata(&agent.key(), &env.mint)), big);
    assert_eq!(env.balance(&ata(&env.treasury.pubkey(), &env.mint)), big / 50);
}
