//! Phase 1: config, agents, bonds, create, accept, mark_paid, release, refund.
//! (Risk-signer success paths are in phase2.rs.)
mod common;

use anchor_lang::prelude::Pubkey;
use common::*;
use remit_escrow::errors::EscrowError as E;
use remit_escrow::instructions::UpdateConfigArgs;
use remit_escrow::state::OrderState;
use solana_keypair::Keypair;
use solana_signer::Signer;

const AMOUNT: u64 = 100 * USDC;
const FEE: u64 = 2 * USDC; // 2% on top
const PENALTY: u64 = 10 * USDC; // 10% of amount, excluding fee

// ================================================================ config

#[test]
fn only_upgrade_authority_can_initialize_config() {
    let mut env = env_uninitialized();
    let attacker = env.stranger();
    let args = default_init_args(&env);
    let ix = env.ix_initialize_config(&attacker.pubkey(), env.mint, args.clone());
    assert_err(&env.send(&[ix], &attacker, &[]), code(E::NotUpgradeAuthority));

    let ua = env.upgrade_authority.insecure_clone();
    let ix = env.ix_initialize_config(&ua.pubkey(), env.mint, args.clone());
    assert_ok(&env.send(&[ix], &ua, &[]));
    let c = env.config();
    assert_eq!(c.mint, env.mint);
    assert_eq!(c.fee_bps, 200);
    assert_eq!(c.penalty_bps, 1_000);
    assert_eq!(c.rates_updated_at, T0);

    // Cannot be initialized twice (e.g. to swap the mint).
    let ix = env.ix_initialize_config(&ua.pubkey(), env.mint, args);
    assert_failed(&env.send(&[ix], &ua, &[]));
}

#[test]
fn config_requires_separate_role_keys() {
    let mut env = env_uninitialized();
    let ua = env.upgrade_authority.insecure_clone();
    let mut args = default_init_args(&env);
    args.arbiter = args.admin;
    let ix = env.ix_initialize_config(&ua.pubkey(), env.mint, args);
    assert_err(&env.send(&[ix], &ua, &[]), code(E::RoleKeysNotDistinct));

    let mut args = default_init_args(&env);
    args.fee_payer = args.risk_signer;
    let ix = env.ix_initialize_config(&ua.pubkey(), env.mint, args);
    assert_err(&env.send(&[ix], &ua, &[]), code(E::RoleKeysNotDistinct));
}

#[test]
fn update_config_is_admin_only_and_validated() {
    let mut env = env();
    let stranger = env.stranger();
    let ix = env.ix_update_config(&stranger.pubkey(), UpdateConfigArgs { fee_bps: Some(0), ..Default::default() });
    assert_err(&env.send(&[ix], &stranger, &[]), code(E::NotAdmin));

    let admin = env.admin.insecure_clone();
    let ix = env.ix_update_config(&admin.pubkey(), UpdateConfigArgs { fee_bps: Some(1_001), ..Default::default() });
    assert_err(&env.send(&[ix], &admin, &[]), code(E::FeeTooHigh));

    let ix = env.ix_update_config(
        &admin.pubkey(),
        UpdateConfigArgs { arbiter: Some(env.fee_payer.pubkey()), ..Default::default() },
    );
    assert_err(&env.send(&[ix], &admin, &[]), code(E::RoleKeysNotDistinct));

    let ix = env.ix_update_config(&admin.pubkey(), UpdateConfigArgs { fee_bps: Some(300), ..Default::default() });
    assert_ok(&env.send(&[ix], &admin, &[]));
    assert_eq!(env.config().fee_bps, 300);
}

#[test]
fn set_rates_is_admin_only_and_refreshes_timestamp() {
    let mut env = env();
    let stranger = env.stranger();
    let ix = env.ix_set_rates(&stranger.pubkey(), 1, 1);
    assert_err(&env.send(&[ix], &stranger, &[]), code(E::NotAdmin));

    env.warp(100);
    let admin = env.admin.insecure_clone();
    let ix = env.ix_set_rates(&admin.pubkey(), 19_000_000, 44_000_000);
    assert_ok(&env.send(&[ix], &admin, &[]));
    let c = env.config();
    assert_eq!((c.zar_per_usd_micro, c.ngn_per_zar_micro, c.rates_updated_at), (19_000_000, 44_000_000, T0 + 100));
}

// ================================================================ agents & bonds

#[test]
fn agent_registration_approval_and_deposit() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let a = env.agent(&agent.key());
    assert!(a.approved);
    assert_eq!((a.bonded, a.reserved), (200 * USDC, 0));
    assert_eq!(env.balance(&bond_vault_pda(&agent.key())), 200 * USDC);
    assert_eq!(env.balance(&ata(&agent.key(), &env.mint)), 0);
}

#[test]
fn only_admin_approves_agents() {
    let mut env = env();
    let p = env.new_user();
    let ix = env.ix_register_agent(&p.key());
    assert_ok(&env.send_as(&[ix], &p.kp));
    let stranger = env.stranger();
    let ix = env.ix_set_agent_approval(&stranger.pubkey(), &p.key(), true);
    assert_err(&env.send(&[ix], &stranger, &[]), code(E::NotAdmin));
    assert!(!env.agent(&p.key()).approved);
}

#[test]
fn unapproved_or_revoked_agent_cannot_accept() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let admin = env.admin.insecure_clone();
    let ix = env.ix_set_agent_approval(&admin.pubkey(), &agent.key(), false);
    assert_ok(&env.send(&[ix], &admin, &[]));
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_err(&env.accept(&agent, &order), code(E::AgentNotApproved));
}

#[test]
fn arbiter_and_role_keys_cannot_register_as_agent() {
    let mut env = env();
    for kp in [env.arbiter.insecure_clone(), env.admin.insecure_clone(), env.risk_signer.insecure_clone()] {
        let ix = env.ix_register_agent(&kp.pubkey());
        assert_err(&env.send_as(&[ix], &kp), code(E::RoleKeyAsParty));
    }
}

#[test]
fn bond_withdrawal_limited_to_unreserved_funds() {
    let mut env = env();
    let agent = env.bonded_agent(150 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_eq!(env.agent(&agent.key()).reserved, AMOUNT);

    let ix = env.ix_withdraw_bond(&agent.key(), 50 * USDC + 1);
    assert_err(&env.send_as(&[ix], &agent.kp), code(E::InsufficientBond));
    let ix = env.ix_withdraw_bond(&agent.key(), 50 * USDC);
    assert_ok(&env.send_as(&[ix], &agent.kp));
    assert_eq!(env.balance(&ata(&agent.key(), &env.mint)), 50 * USDC);
    let a = env.agent(&agent.key());
    assert_eq!((a.bonded, a.reserved), (100 * USDC, 100 * USDC));

    // Final state frees the reservation; the rest can then be withdrawn.
    assert_ok(&env.mark_paid(&agent, &order));
    env.warp(DISPUTE_WINDOW + 1);
    assert_ok(&env.release(&order));
    let ix = env.ix_withdraw_bond(&agent.key(), 100 * USDC);
    assert_ok(&env.send_as(&[ix], &agent.kp));
    let a = env.agent(&agent.key());
    assert_eq!((a.bonded, a.reserved, a.open_orders), (0, 0, 0));
    assert_eq!(env.balance(&bond_vault_pda(&agent.key())), 0);
}

#[test]
fn bond_withdrawal_requires_the_agent_itself() {
    let mut env = env();
    let agent = env.bonded_agent(100 * USDC);
    let thief = env.new_user();
    env.fund(&thief.key(), 0);
    // Thief signs as authority but points at the victim agent's PDAs.
    let mut ix = env.ix_withdraw_bond(&agent.key(), 100 * USDC);
    ix.accounts[0].pubkey = thief.key();
    ix.accounts[5].pubkey = ata(&thief.key(), &env.mint);
    assert_err(&env.send_as(&[ix], &thief.kp), ANCHOR_ERR_CONSTRAINT_SEEDS);
    assert_eq!(env.balance(&bond_vault_pda(&agent.key())), 100 * USDC);
}

#[test]
fn over_reserved_bond_is_rejected() {
    let mut env = env();
    let agent = env.bonded_agent(150 * USDC);
    let (_, _, o1) = env.funded_order(1, AMOUNT);
    let (_, _, o2) = env.funded_order(2, AMOUNT);
    assert_ok(&env.accept(&agent, &o1));
    // 50 unreserved left, order needs 100.
    assert_err(&env.accept(&agent, &o2), code(E::InsufficientBond));
    assert_eq!(env.order(&o2).state, OrderState::Funded);

    // Exactly enough is fine.
    let exact = env.bonded_agent(AMOUNT);
    assert_ok(&env.accept(&exact, &o2));
    assert_eq!(env.agent(&exact.key()).available(), 0);
}

// ================================================================ create_order

#[test]
fn create_order_escrows_amount_plus_fee_and_snapshots() {
    let mut env = env();
    let (sender, recipient, order) = env.funded_order(42, AMOUNT);
    let o = env.order(&order);
    assert_eq!(o.state, OrderState::Funded);
    assert_eq!((o.amount, o.fee, o.penalty), (AMOUNT, FEE, PENALTY));
    assert_eq!(o.payout_ngn_kobo, 100 * 18 * 45 * 100); // N81,000.00
    assert_eq!((o.sender, o.recipient, o.agent), (sender.key(), recipient.key(), Pubkey::default()));
    assert_eq!((o.mint, o.treasury, o.fee_payer), (env.mint, env.treasury.pubkey(), env.fee_payer.pubkey()));
    assert_eq!((o.dispute_window, o.pay_window), (DISPUTE_WINDOW, PAY_WINDOW));
    assert_eq!(o.accept_deadline, T0 + ACCEPT_WINDOW);
    assert_eq!(env.balance(&vault_pda(&order)), AMOUNT + FEE);
    assert_eq!(env.balance(&ata(&sender.key(), &env.mint)), 2 * AMOUNT - AMOUNT - FEE);
    // Sender holds no SOL at all: the fee payer sponsored fees and rent.
    assert_eq!(env.lamports(&sender.key()), 0);
}

#[test]
fn fee_and_penalty_round_down() {
    let mut env = env();
    let (_, _, order) = env.funded_order(1, 1_234_567);
    let o = env.order(&order);
    assert_eq!(o.fee, 24_691); // 24_691.34
    assert_eq!(o.penalty, 123_456); // 123_456.7
    assert_eq!(env.balance(&vault_pda(&order)), 1_234_567 + 24_691);
}

#[test]
fn stale_rate_is_rejected() {
    let mut env = env();
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 1_000 * USDC);

    env.set_time(T0 + RATE_MAX_AGE); // last valid second
    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), AMOUNT));
    assert_ok(&env.send_as(&[ix], &sender.kp));

    env.set_time(T0 + RATE_MAX_AGE + 1);
    let ix = env.ix_create_order(&sender.key(), env.order_args(2, &r.key(), AMOUNT));
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::StaleRate));

    // Admin refresh makes the same rates usable again.
    let admin = env.admin.insecure_clone();
    let ix = env.ix_set_rates(&admin.pubkey(), ZAR_PER_USD, NGN_PER_ZAR);
    assert_ok(&env.send(&[ix], &admin, &[]));
    let ix = env.ix_create_order(&sender.key(), env.order_args(2, &r.key(), AMOUNT));
    assert_ok(&env.send_as(&[ix], &sender.kp));
}

#[test]
fn unexpected_rates_or_fee_are_rejected() {
    let mut env = env();
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 1_000 * USDC);

    let mut a = env.order_args(1, &r.key(), AMOUNT);
    a.expected_zar_per_usd_micro += 1;
    let ix = env.ix_create_order(&sender.key(), a);
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::RateMismatch));

    let mut a = env.order_args(1, &r.key(), AMOUNT);
    a.expected_ngn_per_zar_micro -= 1;
    let ix = env.ix_create_order(&sender.key(), a);
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::RateMismatch));

    let mut a = env.order_args(1, &r.key(), AMOUNT);
    a.expected_fee_bps = 100;
    let ix = env.ix_create_order(&sender.key(), a);
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::FeeMismatch));

    // Rates moved after the user was quoted: the old quote is rejected.
    let admin = env.admin.insecure_clone();
    let ix = env.ix_set_rates(&admin.pubkey(), 19_000_000, NGN_PER_ZAR);
    assert_ok(&env.send(&[ix], &admin, &[]));
    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), AMOUNT));
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::RateMismatch));
}

#[test]
fn high_value_order_without_risk_signer_is_rejected() {
    let mut env = env();
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 1_000 * USDC);
    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), HIGH_VALUE_LIMIT + 1));
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::RiskSignerRequired));
    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), HIGH_VALUE_LIMIT));
    assert_ok(&env.send_as(&[ix], &sender.kp));
}

#[test]
fn create_order_wrong_signer_cannot_spend_victims_usdc() {
    let mut env = env();
    let victim = env.new_user();
    env.fund(&victim.key(), 1_000 * USDC);
    let attacker = env.new_user();
    let r = env.new_user();
    let mut ix = env.ix_create_order(&attacker.key(), env.order_args(1, &r.key(), AMOUNT));
    ix.accounts[4].pubkey = ata(&victim.key(), &env.mint); // sender_token
    assert_err(&env.send_as(&[ix], &attacker.kp), ANCHOR_ERR_CONSTRAINT_TOKEN_OWNER);
    assert_eq!(env.balance(&ata(&victim.key(), &env.mint)), 1_000 * USDC);
}

#[test]
fn create_order_requires_configured_fee_payer() {
    let mut env = env();
    let sender = env.new_user();
    let r = env.new_user();
    env.fund(&sender.key(), 1_000 * USDC);
    let rogue = env.stranger();
    let mut ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), AMOUNT));
    ix.accounts[1].pubkey = rogue.pubkey();
    assert_err(&env.send(&[ix], &rogue, &[&sender.kp]), code(E::WrongFeePayer));
}

#[test]
fn create_order_rejects_wrong_mint() {
    let mut env = env();
    let other_mint = Pubkey::new_unique();
    let auth = env.mint_authority.pubkey();
    env.write_mint(other_mint, auth, 6);
    let sender = env.new_user();
    let r = env.new_user();
    let tok = ata(&sender.key(), &other_mint);
    env.write_token_account(tok, other_mint, sender.key(), 1_000 * USDC);
    let mut ix = env.ix_create_order(&sender.key(), env.order_args(1, &r.key(), AMOUNT));
    ix.accounts[3].pubkey = other_mint;
    ix.accounts[4].pubkey = tok;
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::WrongMint));
}

#[test]
fn invalid_parties_are_rejected() {
    let mut env = env();
    let sender = env.new_user();
    env.fund(&sender.key(), 1_000 * USDC);

    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &sender.key(), AMOUNT));
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::InvalidRecipient));

    let arbiter = env.arbiter.pubkey();
    let ix = env.ix_create_order(&sender.key(), env.order_args(1, &arbiter, AMOUNT));
    assert_err(&env.send_as(&[ix], &sender.kp), code(E::RoleKeyAsParty));

    // Arbiter as sender.
    let arb = env.arbiter.insecure_clone();
    env.fund(&arb.pubkey(), 1_000 * USDC);
    let r = env.new_user();
    let ix = env.ix_create_order(&arb.pubkey(), env.order_args(1, &r.key(), AMOUNT));
    assert_err(&env.send_as(&[ix], &arb), code(E::RoleKeyAsParty));
}

// ================================================================ accept_order

#[test]
fn accept_deadline_boundaries() {
    let mut env = env();
    let agent = env.bonded_agent(500 * USDC);
    let (_, _, o1) = env.funded_order(1, AMOUNT);
    let (_, _, o2) = env.funded_order(2, AMOUNT);
    env.set_time(T0 + ACCEPT_WINDOW); // now == deadline: allowed
    assert_ok(&env.accept(&agent, &o1));
    let o = env.order(&o1);
    assert_eq!((o.state, o.agent, o.accepted_at), (OrderState::Accepted, agent.key(), T0 + ACCEPT_WINDOW));
    assert_eq!(o.pay_deadline, T0 + ACCEPT_WINDOW + PAY_WINDOW);

    env.set_time(T0 + ACCEPT_WINDOW + 1);
    assert_err(&env.accept(&agent, &o2), code(E::DeadlinePassed));
}

#[test]
fn accept_wrong_signer_and_double_accept() {
    let mut env = env();
    let agent = env.bonded_agent(500 * USDC);
    let other = env.bonded_agent(500 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);

    // Not an agent at all.
    let stranger = env.new_user();
    assert_err(&env.accept(&stranger, &order), ANCHOR_ERR_ACCOUNT_NOT_INITIALIZED);

    assert_ok(&env.accept(&agent, &order));
    assert_err(&env.accept(&other, &order), code(E::InvalidState));
    assert_eq!(env.agent(&other.key()).reserved, 0);
}

#[test]
fn agent_cannot_be_sender_or_recipient() {
    let mut env = env();
    let (sender, recipient, order) = env.funded_order(1, AMOUNT);
    let admin = env.admin.insecure_clone();
    for p in [&recipient, &sender] {
        env.fund(&p.key(), 200 * USDC);
        let ix = env.ix_register_agent(&p.key());
        assert_ok(&env.send_as(&[ix], &p.kp));
        let ix = env.ix_set_agent_approval(&admin.pubkey(), &p.key(), true);
        assert_ok(&env.send(&[ix], &admin, &[]));
        let ix = env.ix_deposit_bond(&p.key(), 200 * USDC);
        assert_ok(&env.send_as(&[ix], &p.kp));
        assert_err(&env.accept(p, &order), code(E::AgentIsParty));
    }
}

// ================================================================ mark_paid

#[test]
fn mark_paid_only_by_assigned_agent_before_deadline() {
    let mut env = env();
    let agent = env.bonded_agent(500 * USDC);
    let other = env.bonded_agent(500 * USDC);
    let (_, _, o1) = env.funded_order(1, AMOUNT);
    let (_, _, o2) = env.funded_order(2, AMOUNT);
    assert_ok(&env.accept(&agent, &o1));
    assert_ok(&env.accept(&agent, &o2));

    assert_err(&env.mark_paid(&other, &o1), code(E::NotAssignedAgent));
    let ix = env.ix_mark_paid(&agent.key(), &o1, [0u8; 32]);
    assert_err(&env.send_as(&[ix], &agent.kp), code(E::EmptyProof));

    env.set_time(T0 + PAY_WINDOW); // == pay_deadline: allowed
    assert_ok(&env.mark_paid(&agent, &o1));
    let o = env.order(&o1);
    assert_eq!((o.state, o.paid_at, o.proof_hash), (OrderState::Paid, T0 + PAY_WINDOW, [7u8; 32]));
    assert_err(&env.mark_paid(&agent, &o1), code(E::InvalidState));

    env.set_time(T0 + PAY_WINDOW + 1);
    assert_err(&env.mark_paid(&agent, &o2), code(E::DeadlinePassed));
}

// ================================================================ release

#[test]
fn happy_path_release_pays_agent_and_treasury() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));

    let vault = vault_pda(&order);
    let vault_rent = env.lamports(&vault);
    let fp_before = env.lamports(&env.fee_payer.pubkey());
    let treasury_ata = ata(&env.treasury.pubkey(), &env.mint);
    assert!(!env.exists(&treasury_ata), "treasury ATA starts missing");

    env.warp(DISPUTE_WINDOW + 1);
    assert_ok(&env.release(&order)); // a stranger calls it

    assert_eq!(env.balance(&ata(&agent.key(), &env.mint)), AMOUNT);
    assert_eq!(env.balance(&treasury_ata), FEE);
    assert!(!env.exists(&vault), "vault closed");
    assert_eq!(env.lamports(&env.fee_payer.pubkey()), fp_before + vault_rent, "rent back to fee payer");
    let o = env.order(&order);
    assert_eq!(o.state, OrderState::Released);
    let a = env.agent(&agent.key());
    assert_eq!((a.bonded, a.reserved, a.open_orders), (200 * USDC, 0, 0));
}

#[test]
fn release_creates_missing_agent_token_account() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    // Agent's ATA disappears (closed after depositing everything).
    let agent_ata = ata(&agent.key(), &env.mint);
    env.svm.set_account(agent_ata, Default::default()).unwrap();
    assert!(!env.exists(&agent_ata));

    env.warp(DISPUTE_WINDOW + 1);
    assert_ok(&env.release(&order));
    assert_eq!(env.balance(&agent_ata), AMOUNT);
}

#[test]
fn release_only_after_dispute_window() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_err(&env.release(&order), code(E::InvalidState)); // Accepted, not Paid
    assert_ok(&env.mark_paid(&agent, &order));
    let paid_at = env.order(&order).paid_at;

    env.set_time(paid_at + DISPUTE_WINDOW); // last second of the window
    assert_err(&env.release(&order), code(E::DisputeWindowOpen));
    env.set_time(paid_at + DISPUTE_WINDOW + 1);
    assert_ok(&env.release(&order));
}

#[test]
fn double_release_and_refund_after_release_fail() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (sender, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    env.warp(DISPUTE_WINDOW + 1);
    assert_ok(&env.release(&order));

    let agent_ata = ata(&agent.key(), &env.mint);
    let treasury_ata = ata(&env.treasury.pubkey(), &env.mint);
    let sender_ata = ata(&sender.key(), &env.mint);
    let before = (env.balance(&agent_ata), env.balance(&treasury_ata), env.balance(&sender_ata));

    assert_failed(&env.release(&order));
    env.warp(PAY_WINDOW + ACCEPT_WINDOW);
    assert_failed(&env.refund(&order));

    let after = (env.balance(&agent_ata), env.balance(&treasury_ata), env.balance(&sender_ata));
    assert_eq!(before, after);
    assert_eq!(env.order(&order).state, OrderState::Released);
    let a = env.agent(&agent.key());
    assert_eq!((a.reserved, a.bonded), (0, 200 * USDC));
}

#[test]
fn release_rejects_wrong_destinations() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    env.warp(DISPUTE_WINDOW + 1);

    let attacker = env.stranger();
    env.fund(&attacker.pubkey(), 0);
    let o = env.order(&order);
    let mint = env.mint;

    let mut r = ReleaseOverrides::honest(&o, mint);
    r.treasury = attacker.pubkey();
    r.treasury_token = ata(&attacker.pubkey(), &mint);
    let ix = env.ix_release_custom(&attacker.pubkey(), &order, r);
    assert_err(&env.send(&[ix], &attacker, &[]), ANCHOR_ERR_CONSTRAINT_ADDRESS);

    let mut r = ReleaseOverrides::honest(&o, mint);
    r.fee_payer = attacker.pubkey();
    let ix = env.ix_release_custom(&attacker.pubkey(), &order, r);
    assert_err(&env.send(&[ix], &attacker, &[]), code(E::WrongFeePayer));

    // Correct authorities, but the token account belongs to the attacker.
    let mut r = ReleaseOverrides::honest(&o, mint);
    r.agent_token = ata(&attacker.pubkey(), &mint);
    let ix = env.ix_release_custom(&attacker.pubkey(), &order, r);
    assert_failed(&env.send(&[ix], &attacker, &[]));

    let mut r = ReleaseOverrides::honest(&o, mint);
    r.treasury_token = ata(&attacker.pubkey(), &mint);
    let ix = env.ix_release_custom(&attacker.pubkey(), &order, r);
    assert_failed(&env.send(&[ix], &attacker, &[]));

    assert_eq!(env.balance(&ata(&attacker.pubkey(), &mint)), 0);
    assert_ok(&env.release(&order));
}

#[test]
fn surplus_in_vault_is_swept_to_treasury_on_release() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    let griefer = env.new_user();
    let g_ata = env.fund(&griefer.key(), 5 * USDC);
    let ix = env.ix_spl_transfer(&g_ata, &vault_pda(&order), &griefer.key(), 5 * USDC);
    assert_ok(&env.send_as(&[ix], &griefer.kp));
    assert_eq!(env.balance(&vault_pda(&order)), AMOUNT + FEE + 5 * USDC);

    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    env.warp(DISPUTE_WINDOW + 1);
    assert_ok(&env.release(&order));
    assert_eq!(env.balance(&ata(&agent.key(), &env.mint)), AMOUNT);
    assert_eq!(env.balance(&ata(&env.treasury.pubkey(), &env.mint)), FEE + 5 * USDC);
    assert!(!env.exists(&vault_pda(&order)));
}

// ================================================================ refund

#[test]
fn early_refund_rejected_then_funded_refund_returns_amount_plus_fee() {
    let mut env = env();
    let (sender, _, order) = env.funded_order(1, AMOUNT);
    let sender_ata = ata(&sender.key(), &env.mint);
    let start = env.balance(&sender_ata);

    env.set_time(T0 + ACCEPT_WINDOW); // == deadline: too early
    assert_err(&env.refund(&order), code(E::DeadlineNotReached));

    let vault_rent = env.lamports(&vault_pda(&order));
    let fp_before = env.lamports(&env.fee_payer.pubkey());
    env.set_time(T0 + ACCEPT_WINDOW + 1);
    assert_ok(&env.refund(&order));
    assert_eq!(env.balance(&sender_ata), start + AMOUNT + FEE);
    assert_eq!(env.order(&order).state, OrderState::Refunded);
    assert!(!env.exists(&vault_pda(&order)));
    assert_eq!(env.lamports(&env.fee_payer.pubkey()), fp_before + vault_rent);

    // Late accept and double refund both fail.
    let agent = env.bonded_agent(200 * USDC);
    assert_failed(&env.accept(&agent, &order));
    assert_failed(&env.refund(&order));
    assert_eq!(env.balance(&sender_ata), start + AMOUNT + FEE);
}

#[test]
fn accepted_refund_pays_penalty_from_bond_and_frees_reservation() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (sender, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    let pay_deadline = env.order(&order).pay_deadline;
    let sender_ata = ata(&sender.key(), &env.mint);
    let start = env.balance(&sender_ata);

    env.set_time(pay_deadline);
    assert_err(&env.refund(&order), code(E::DeadlineNotReached));
    env.set_time(pay_deadline + 1);
    assert_ok(&env.refund(&order));

    assert_eq!(env.balance(&sender_ata), start + AMOUNT + FEE + PENALTY);
    assert_eq!(env.balance(&bond_vault_pda(&agent.key())), 200 * USDC - PENALTY);
    let a = env.agent(&agent.key());
    assert_eq!((a.bonded, a.reserved, a.open_orders), (200 * USDC - PENALTY, 0, 0));
    assert_eq!(env.order(&order).state, OrderState::Refunded);

    // Freed bond is withdrawable in full.
    let ix = env.ix_withdraw_bond(&agent.key(), 190 * USDC);
    assert_ok(&env.send_as(&[ix], &agent.kp));
}

#[test]
fn refund_creates_missing_sender_token_account_and_sweeps_surplus() {
    let mut env = env();
    let (sender, _, order) = env.funded_order(1, AMOUNT);
    let griefer = env.new_user();
    let g_ata = env.fund(&griefer.key(), 3 * USDC);
    let ix = env.ix_spl_transfer(&g_ata, &vault_pda(&order), &griefer.key(), 3 * USDC);
    assert_ok(&env.send_as(&[ix], &griefer.kp));

    let sender_ata = ata(&sender.key(), &env.mint);
    env.svm.set_account(sender_ata, Default::default()).unwrap();
    env.set_time(T0 + ACCEPT_WINDOW + 1);
    assert_ok(&env.refund(&order));
    assert_eq!(env.balance(&sender_ata), AMOUNT + FEE + 3 * USDC);
}

#[test]
fn accepted_refund_requires_correct_agent_accounts() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let other = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    env.warp(PAY_WINDOW + 1);
    let caller = env.stranger();
    let o = env.order(&order);

    let ix = env.ix_refund_custom(&caller.pubkey(), &order, o.sender, None, None, o.fee_payer);
    assert_err(&env.send(&[ix], &caller, &[]), code(E::AgentAccountsRequired));

    let ix = env.ix_refund_custom(
        &caller.pubkey(), &order, o.sender,
        Some(agent_pda(&agent.key())), Some(bond_vault_pda(&other.key())), o.fee_payer,
    );
    assert_err(&env.send(&[ix], &caller, &[]), code(E::WrongBondVault));

    let ix = env.ix_refund_custom(
        &caller.pubkey(), &order, o.sender,
        Some(agent_pda(&other.key())), Some(bond_vault_pda(&other.key())), o.fee_payer,
    );
    assert_err(&env.send(&[ix], &caller, &[]), ANCHOR_ERR_CONSTRAINT_SEEDS);

    let attacker = Keypair::new();
    let ix = env.ix_refund_custom(
        &caller.pubkey(), &order, attacker.pubkey(),
        Some(agent_pda(&agent.key())), Some(bond_vault_pda(&agent.key())), o.fee_payer,
    );
    assert_err(&env.send(&[ix], &caller, &[]), ANCHOR_ERR_CONSTRAINT_ADDRESS);

    assert_eq!(env.balance(&bond_vault_pda(&other.key())), 200 * USDC);
    assert_ok(&env.refund(&order));
}

#[test]
fn paid_order_cannot_be_refunded() {
    let mut env = env();
    let agent = env.bonded_agent(200 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));
    env.warp(PAY_WINDOW + ACCEPT_WINDOW + DISPUTE_WINDOW);
    assert_err(&env.refund(&order), code(E::InvalidState));
}

// ================================================================ snapshots

/// Refund path: an open order keeps its own pay window, penalty and fee
/// payer after the admin changes all of them; new orders get the new values.
#[test]
fn admin_changes_do_not_affect_open_orders() {
    let mut env = env();
    let agent = env.bonded_agent(500 * USDC);
    let (sender, _, open) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &open));

    let old_fee_payer = env.fee_payer.pubkey();
    let new_treasury = Pubkey::new_unique();
    let admin = env.admin.insecure_clone();
    let ix = env.ix_update_config(
        &admin.pubkey(),
        UpdateConfigArgs {
            treasury: Some(new_treasury),
            fee_payer: Some(Keypair::new().pubkey()),
            fee_bps: Some(900),
            penalty_bps: Some(10_000),
            pay_window: Some(10 * PAY_WINDOW),
            dispute_window: Some(10 * DISPUTE_WINDOW),
            ..Default::default()
        },
    );
    assert_ok(&env.send(&[ix], &admin, &[]));

    // Old 1800 s pay window still applies (the new one would be 18000 s).
    env.warp(PAY_WINDOW + 1);
    assert_err(&env.mark_paid(&agent, &open), code(E::DeadlinePassed));

    // Old 10% penalty and old fee payer apply on refund.
    let start = env.balance(&ata(&sender.key(), &env.mint));
    let fp_before = env.lamports(&old_fee_payer);
    let vault_rent = env.lamports(&vault_pda(&open));
    assert_ok(&env.refund(&open));
    assert_eq!(env.balance(&ata(&sender.key(), &env.mint)), start + AMOUNT + FEE + PENALTY);
    assert_eq!(env.lamports(&old_fee_payer), fp_before + vault_rent);
    assert_eq!(env.balance(&bond_vault_pda(&agent.key())), 500 * USDC - PENALTY);

    // A new order snapshots the new settings (fee payer restored so the
    // harness's sponsor can still sign; rates refreshed after the warp).
    let ix = env.ix_update_config(
        &admin.pubkey(),
        UpdateConfigArgs { fee_bps: Some(FEE_BPS), fee_payer: Some(old_fee_payer), ..Default::default() },
    );
    assert_ok(&env.send(&[ix], &admin, &[]));
    let ix = env.ix_set_rates(&admin.pubkey(), ZAR_PER_USD, NGN_PER_ZAR);
    assert_ok(&env.send(&[ix], &admin, &[]));
    let (_, _, fresh) = env.funded_order(2, AMOUNT);
    let o = env.order(&fresh);
    assert_eq!((o.treasury, o.dispute_window, o.pay_window, o.penalty), (new_treasury, 10 * DISPUTE_WINDOW, 10 * PAY_WINDOW, AMOUNT));
}

#[test]
fn snapshot_dispute_window_fee_and_treasury_used_at_release() {
    let mut env = env();
    let agent = env.bonded_agent(500 * USDC);
    let (_, _, order) = env.funded_order(1, AMOUNT);
    assert_ok(&env.accept(&agent, &order));
    assert_ok(&env.mark_paid(&agent, &order));

    let old_treasury = env.treasury.pubkey();
    let old_fee_payer = env.fee_payer.pubkey();
    let admin = env.admin.insecure_clone();
    let ix = env.ix_update_config(
        &admin.pubkey(),
        UpdateConfigArgs {
            treasury: Some(Pubkey::new_unique()),
            fee_payer: Some(Keypair::new().pubkey()),
            fee_bps: Some(900),
            dispute_window: Some(100 * DISPUTE_WINDOW),
            ..Default::default()
        },
    );
    assert_ok(&env.send(&[ix], &admin, &[]));

    env.warp(DISPUTE_WINDOW + 1); // old window has closed
    let vault_rent = env.lamports(&vault_pda(&order));
    let fp_before = env.lamports(&old_fee_payer);
    assert_ok(&env.release(&order));
    assert_eq!(env.balance(&ata(&old_treasury, &env.mint)), FEE);
    assert_eq!(env.lamports(&old_fee_payer), fp_before + vault_rent);
}
