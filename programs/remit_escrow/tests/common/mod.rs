//! Shared LiteSVM harness. Loads the compiled program from target/deploy,
//! so run `npm run program:build` (cargo build-sbf) before `cargo test`.
#![allow(dead_code)]

use anchor_lang::prelude::Pubkey;
use anchor_lang::{AccountDeserialize, InstructionData, ToAccountMetas};
use litesvm::types::TransactionResult;
use litesvm::LiteSVM;
use solana_account::Account;
use solana_clock::Clock;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;

use remit_escrow::instructions::{CreateOrderArgs, InitConfigArgs, UpdateConfigArgs};
use remit_escrow::state::*;

pub const PROGRAM_ID: Pubkey = remit_escrow::ID;
pub const TOKEN_PROGRAM: Pubkey = anchor_lang::pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
pub const ATA_PROGRAM: Pubkey = anchor_lang::pubkey!("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const SYSTEM_PROGRAM: Pubkey = anchor_lang::pubkey!("11111111111111111111111111111111");
pub const LOADER_V3: Pubkey = anchor_lang::pubkey!("BPFLoaderUpgradeab1e11111111111111111111111");

pub const T0: i64 = 1_800_000_000;
pub const USDC: u64 = 1_000_000;
pub const FEE_BPS: u16 = 200;
pub const PENALTY_BPS: u16 = 1_000;
pub const ZAR_PER_USD: u64 = 18_000_000; // 18.000000
pub const NGN_PER_ZAR: u64 = 45_000_000; // 45.000000
pub const RATE_MAX_AGE: i64 = 600;
pub const HIGH_VALUE_LIMIT: u64 = 500 * USDC;
pub const ACCEPT_WINDOW: i64 = 900;
pub const PAY_WINDOW: i64 = 1_800;
pub const DISPUTE_WINDOW: i64 = 3_600;

pub const ANCHOR_ERR_ACCOUNT_NOT_INITIALIZED: u32 = 3012;
pub const ANCHOR_ERR_CONSTRAINT_ADDRESS: u32 = 2012;
pub const ANCHOR_ERR_CONSTRAINT_SEEDS: u32 = 2006;
pub const ANCHOR_ERR_CONSTRAINT_HAS_ONE: u32 = 2001;
pub const ANCHOR_ERR_CONSTRAINT_TOKEN_OWNER: u32 = 2015;
pub const ANCHOR_ERR_ATA: u32 = 2009; // ConstraintAssociated

pub struct Env {
    pub svm: LiteSVM,
    pub upgrade_authority: Keypair,
    pub admin: Keypair,
    pub arbiter: Keypair,
    pub risk_signer: Keypair,
    pub fee_payer: Keypair,
    pub treasury: Keypair,
    pub mint_authority: Keypair,
    pub mint: Pubkey,
}

pub struct Party {
    pub kp: Keypair,
}
impl Party {
    pub fn key(&self) -> Pubkey {
        self.kp.pubkey()
    }
}

// ------------------------------------------------------------ PDAs

pub fn config_pda() -> Pubkey {
    Pubkey::find_program_address(&[CONFIG_SEED], &PROGRAM_ID).0
}
pub fn agent_pda(authority: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[AGENT_SEED, authority.as_ref()], &PROGRAM_ID).0
}
pub fn bond_vault_pda(authority: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[BOND_VAULT_SEED, agent_pda(authority).as_ref()], &PROGRAM_ID).0
}
pub fn order_pda(sender: &Pubkey, id: u64) -> Pubkey {
    Pubkey::find_program_address(&[ORDER_SEED, sender.as_ref(), &id.to_le_bytes()], &PROGRAM_ID).0
}
pub fn vault_pda(order: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED, order.as_ref()], &PROGRAM_ID).0
}
pub fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN_PROGRAM.as_ref(), mint.as_ref()], &ATA_PROGRAM).0
}
pub fn program_data_pda() -> Pubkey {
    Pubkey::find_program_address(&[PROGRAM_ID.as_ref()], &LOADER_V3).0
}

// ------------------------------------------------------------ setup

pub fn program_so() -> Vec<u8> {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../../target/deploy/remit_escrow.so");
    std::fs::read(path).expect("target/deploy/remit_escrow.so missing: run `npm run program:build` first")
}

/// Environment with the program deployed (upgrade authority set) but no config.
pub fn env_uninitialized() -> Env {
    let mut svm = LiteSVM::new();
    svm.add_program(PROGRAM_ID, &program_so()).unwrap();

    let upgrade_authority = Keypair::new();
    // LiteSVM deploys with no upgrade authority. Write ours into the
    // ProgramData header: tag u32 | slot u64 | Option<Pubkey> (1 + 32).
    let pd = program_data_pda();
    let mut acc = svm.get_account(&pd).unwrap();
    acc.data[12] = 1;
    acc.data[13..45].copy_from_slice(upgrade_authority.pubkey().as_ref());
    svm.set_account(pd, acc).unwrap();

    let mut clock: Clock = svm.get_sysvar();
    clock.unix_timestamp = T0;
    svm.set_sysvar(&clock);

    let env = Env {
        svm,
        upgrade_authority,
        admin: Keypair::new(),
        arbiter: Keypair::new(),
        risk_signer: Keypair::new(),
        fee_payer: Keypair::new(),
        treasury: Keypair::new(),
        mint_authority: Keypair::new(),
        mint: Pubkey::new_unique(),
    };
    let mut env = env;
    for k in [
        env.upgrade_authority.pubkey(),
        env.admin.pubkey(),
        env.arbiter.pubkey(),
        env.risk_signer.pubkey(),
        env.fee_payer.pubkey(),
    ] {
        env.svm.airdrop(&k, 100_000_000_000).unwrap();
    }
    let (mint, auth) = (env.mint, env.mint_authority.pubkey());
    env.write_mint(mint, auth, 6);
    env
}

pub fn default_init_args(env: &Env) -> InitConfigArgs {
    InitConfigArgs {
        admin: env.admin.pubkey(),
        arbiter: env.arbiter.pubkey(),
        risk_signer: env.risk_signer.pubkey(),
        fee_payer: env.fee_payer.pubkey(),
        treasury: env.treasury.pubkey(),
        fee_bps: FEE_BPS,
        penalty_bps: PENALTY_BPS,
        zar_per_usd_micro: ZAR_PER_USD,
        ngn_per_zar_micro: NGN_PER_ZAR,
        rate_max_age: RATE_MAX_AGE,
        high_value_limit: HIGH_VALUE_LIMIT,
        accept_window: ACCEPT_WINDOW,
        pay_window: PAY_WINDOW,
        dispute_window: DISPUTE_WINDOW,
    }
}

/// Fully initialized environment.
pub fn env() -> Env {
    let mut env = env_uninitialized();
    let args = default_init_args(&env);
    let ua = env.upgrade_authority.insecure_clone();
    let ix = env.ix_initialize_config(&ua.pubkey(), env.mint, args);
    env.send(&[ix], &ua, &[]).expect("initialize_config");
    env
}

impl Env {
    // ------------------------------------------------------------ raw accounts

    pub fn write_mint(&mut self, mint: Pubkey, authority: Pubkey, decimals: u8) {
        let mut d = vec![0u8; 82];
        d[0..4].copy_from_slice(&1u32.to_le_bytes());
        d[4..36].copy_from_slice(authority.as_ref());
        d[36..44].copy_from_slice(&u64::MAX.to_le_bytes()); // supply: irrelevant for tests
        d[44] = decimals;
        d[45] = 1;
        self.put(mint, d, TOKEN_PROGRAM);
    }

    /// Create (or overwrite) `owner`'s associated token account with `amount`.
    pub fn fund(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let addr = ata(owner, &self.mint);
        let mint = self.mint;
        self.write_token_account(addr, mint, *owner, amount);
        addr
    }

    pub fn write_token_account(&mut self, addr: Pubkey, mint: Pubkey, owner: Pubkey, amount: u64) {
        let mut d = vec![0u8; 165];
        d[0..32].copy_from_slice(mint.as_ref());
        d[32..64].copy_from_slice(owner.as_ref());
        d[64..72].copy_from_slice(&amount.to_le_bytes());
        d[108] = 1; // Initialized
        self.put(addr, d, TOKEN_PROGRAM);
    }

    fn put(&mut self, addr: Pubkey, data: Vec<u8>, owner: Pubkey) {
        let lamports = self.svm.minimum_balance_for_rent_exemption(data.len());
        self.svm
            .set_account(addr, Account { lamports, data, owner, executable: false, rent_epoch: 0 })
            .unwrap();
    }

    pub fn exists(&self, addr: &Pubkey) -> bool {
        self.svm.get_account(addr).map(|a| a.lamports > 0).unwrap_or(false)
    }

    pub fn balance(&self, token_account: &Pubkey) -> u64 {
        match self.svm.get_account(token_account) {
            Some(a) if a.data.len() >= 72 => u64::from_le_bytes(a.data[64..72].try_into().unwrap()),
            _ => 0,
        }
    }

    pub fn lamports(&self, addr: &Pubkey) -> u64 {
        self.svm.get_account(addr).map(|a| a.lamports).unwrap_or(0)
    }

    pub fn order(&self, addr: &Pubkey) -> Order {
        self.read(addr)
    }
    pub fn agent(&self, authority: &Pubkey) -> Agent {
        self.read(&agent_pda(authority))
    }
    pub fn config(&self) -> Config {
        self.read(&config_pda())
    }
    fn read<T: AccountDeserialize>(&self, addr: &Pubkey) -> T {
        let acc = self.svm.get_account(addr).expect("account missing");
        T::try_deserialize(&mut acc.data.as_slice()).unwrap()
    }

    // ------------------------------------------------------------ clock

    pub fn now(&self) -> i64 {
        self.svm.get_sysvar::<Clock>().unix_timestamp
    }
    pub fn set_time(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        c.slot += 1;
        self.svm.set_sysvar(&c);
    }
    pub fn warp(&mut self, secs: i64) {
        let t = self.now() + secs;
        self.set_time(t);
    }

    // ------------------------------------------------------------ tx

    /// `payer` pays the transaction fee and signs; `others` co-sign.
    pub fn send(&mut self, ixs: &[Instruction], payer: &Keypair, others: &[&Keypair]) -> TransactionResult {
        let mut signers: Vec<&Keypair> = vec![payer];
        signers.extend_from_slice(others);
        let tx = Transaction::new_signed_with_payer(ixs, Some(&payer.pubkey()), &signers, self.svm.latest_blockhash());
        let res = self.svm.send_transaction(tx);
        // Fresh blockhash so an identical retry is a new transaction, not a duplicate.
        self.svm.expire_blockhash();
        res
    }

    /// Sponsored user action: the fee payer pays and signs, the user co-signs.
    pub fn send_as(&mut self, ixs: &[Instruction], user: &Keypair) -> TransactionResult {
        let fp = self.fee_payer.insecure_clone();
        self.send(ixs, &fp, &[user])
    }

    pub fn new_user(&mut self) -> Party {
        let kp = Keypair::new();
        Party { kp }
    }

    // ------------------------------------------------------------ instructions

    pub fn ix_initialize_config(&self, upgrade_authority: &Pubkey, mint: Pubkey, args: InitConfigArgs) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::InitializeConfig {
                upgrade_authority: *upgrade_authority,
                config: config_pda(),
                mint,
                program: PROGRAM_ID,
                program_data: program_data_pda(),
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::InitializeConfig { args }.data(),
        }
    }

    pub fn ix_update_config(&self, admin: &Pubkey, args: UpdateConfigArgs) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::AdminOnly { admin: *admin, config: config_pda() }.to_account_metas(None),
            data: remit_escrow::instruction::UpdateConfig { args }.data(),
        }
    }

    pub fn ix_set_rates(&self, admin: &Pubkey, zar: u64, ngn: u64) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::AdminOnly { admin: *admin, config: config_pda() }.to_account_metas(None),
            data: remit_escrow::instruction::SetRates { zar_per_usd_micro: zar, ngn_per_zar_micro: ngn }.data(),
        }
    }

    pub fn ix_register_agent(&self, authority: &Pubkey) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::RegisterAgent {
                authority: *authority,
                fee_payer: self.fee_payer.pubkey(),
                config: config_pda(),
                mint: self.mint,
                agent: agent_pda(authority),
                bond_vault: bond_vault_pda(authority),
                token_program: TOKEN_PROGRAM,
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::RegisterAgent {}.data(),
        }
    }

    pub fn ix_set_agent_approval(&self, admin: &Pubkey, authority: &Pubkey, approved: bool) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::SetAgentApproval {
                admin: *admin,
                config: config_pda(),
                agent: agent_pda(authority),
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::SetAgentApproval { approved }.data(),
        }
    }

    fn bond_accounts(&self, authority: &Pubkey) -> Vec<AccountMeta> {
        remit_escrow::accounts::Bond {
            authority: *authority,
            config: config_pda(),
            mint: self.mint,
            agent: agent_pda(authority),
            bond_vault: bond_vault_pda(authority),
            agent_token: ata(authority, &self.mint),
            token_program: TOKEN_PROGRAM,
        }
        .to_account_metas(None)
    }

    pub fn ix_deposit_bond(&self, authority: &Pubkey, amount: u64) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: self.bond_accounts(authority),
            data: remit_escrow::instruction::DepositBond { amount }.data(),
        }
    }

    pub fn ix_withdraw_bond(&self, authority: &Pubkey, amount: u64) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: self.bond_accounts(authority),
            data: remit_escrow::instruction::WithdrawBond { amount }.data(),
        }
    }

    pub fn order_args(&self, id: u64, recipient: &Pubkey, amount: u64) -> CreateOrderArgs {
        CreateOrderArgs {
            order_id: id,
            recipient: *recipient,
            amount,
            expected_zar_per_usd_micro: ZAR_PER_USD,
            expected_ngn_per_zar_micro: NGN_PER_ZAR,
            expected_fee_bps: FEE_BPS,
        }
    }

    pub fn ix_create_order(&self, sender: &Pubkey, args: CreateOrderArgs) -> Instruction {
        self.ix_create_order_risk(sender, args, None)
    }

    pub fn ix_create_order_risk(&self, sender: &Pubkey, args: CreateOrderArgs, risk_signer: Option<Pubkey>) -> Instruction {
        let order = order_pda(sender, args.order_id);
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::CreateOrder {
                sender: *sender,
                fee_payer: self.fee_payer.pubkey(),
                config: config_pda(),
                mint: self.mint,
                sender_token: ata(sender, &self.mint),
                order,
                vault: vault_pda(&order),
                risk_signer,
                token_program: TOKEN_PROGRAM,
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::CreateOrder { args }.data(),
        }
    }

    pub fn ix_confirm_receipt(&self, recipient: &Pubkey, payer: &Pubkey, order: &Pubkey) -> Instruction {
        let o = self.order(order);
        let r = ReleaseOverrides::honest(&o, self.mint);
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::ConfirmReceipt {
                recipient: *recipient,
                payer: *payer,
                order: *order,
                vault: vault_pda(order),
                mint: self.mint,
                agent: agent_pda(&r.agent_authority),
                agent_authority: r.agent_authority,
                agent_token: r.agent_token,
                treasury: r.treasury,
                treasury_token: r.treasury_token,
                fee_payer: r.fee_payer,
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::ConfirmReceipt {}.data(),
        }
    }

    pub fn ix_dispute(&self, party: &Pubkey, order: &Pubkey) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::OpenDispute { party: *party, order: *order }.to_account_metas(None),
            data: remit_escrow::instruction::Dispute {}.data(),
        }
    }

    pub fn resolve_accounts(&self, arbiter: &Pubkey, payer: &Pubkey, order: &Pubkey) -> remit_escrow::accounts::ResolveDispute {
        let o = self.order(order);
        remit_escrow::accounts::ResolveDispute {
            arbiter: *arbiter,
            payer: *payer,
            config: config_pda(),
            order: *order,
            vault: vault_pda(order),
            mint: self.mint,
            agent: agent_pda(&o.agent),
            bond_vault: bond_vault_pda(&o.agent),
            agent_authority: o.agent,
            agent_token: ata(&o.agent, &self.mint),
            treasury: o.treasury,
            treasury_token: ata(&o.treasury, &self.mint),
            sender: o.sender,
            sender_token: ata(&o.sender, &self.mint),
            fee_payer: o.fee_payer,
            token_program: TOKEN_PROGRAM,
            associated_token_program: ATA_PROGRAM,
            system_program: SYSTEM_PROGRAM,
        }
    }

    pub fn ix_resolve(&self, accounts: remit_escrow::accounts::ResolveDispute, ruling: remit_escrow::instructions::Ruling) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: accounts.to_account_metas(None),
            data: remit_escrow::instruction::ResolveDispute { ruling }.data(),
        }
    }

    pub fn ix_accept(&self, agent: &Pubkey, order: &Pubkey) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::AcceptOrder {
                agent_authority: *agent,
                config: config_pda(),
                agent: agent_pda(agent),
                order: *order,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::AcceptOrder {}.data(),
        }
    }

    pub fn ix_mark_paid(&self, agent: &Pubkey, order: &Pubkey, proof_hash: [u8; 32]) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::MarkPaid { agent_authority: *agent, order: *order }.to_account_metas(None),
            data: remit_escrow::instruction::MarkPaid { proof_hash }.data(),
        }
    }

    /// Release with destinations derived from the order (the honest caller).
    pub fn ix_release(&self, payer: &Pubkey, order: &Pubkey) -> Instruction {
        let o = self.order(order);
        self.ix_release_custom(payer, order, ReleaseOverrides::honest(&o, self.mint))
    }

    pub fn ix_release_custom(&self, payer: &Pubkey, order: &Pubkey, r: ReleaseOverrides) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::Release {
                payer: *payer,
                order: *order,
                vault: vault_pda(order),
                mint: self.mint,
                agent: agent_pda(&r.agent_authority),
                agent_authority: r.agent_authority,
                agent_token: r.agent_token,
                treasury: r.treasury,
                treasury_token: r.treasury_token,
                fee_payer: r.fee_payer,
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::Release {}.data(),
        }
    }

    /// Refund with the right accounts for the order's current state.
    pub fn ix_refund(&self, payer: &Pubkey, order: &Pubkey) -> Instruction {
        let o = self.order(order);
        let with_agent = o.agent != Pubkey::default();
        let agent = with_agent.then(|| agent_pda(&o.agent));
        let bond = with_agent.then(|| bond_vault_pda(&o.agent));
        self.ix_refund_custom(payer, order, o.sender, agent, bond, o.fee_payer)
    }

    pub fn ix_refund_custom(
        &self,
        payer: &Pubkey,
        order: &Pubkey,
        sender: Pubkey,
        agent: Option<Pubkey>,
        bond_vault: Option<Pubkey>,
        fee_payer: Pubkey,
    ) -> Instruction {
        Instruction {
            program_id: PROGRAM_ID,
            accounts: remit_escrow::accounts::Refund {
                payer: *payer,
                order: *order,
                vault: vault_pda(order),
                mint: self.mint,
                sender,
                sender_token: ata(&sender, &self.mint),
                agent,
                bond_vault,
                fee_payer,
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: SYSTEM_PROGRAM,
            }
            .to_account_metas(None),
            data: remit_escrow::instruction::Refund {}.data(),
        }
    }

    /// Plain SPL Token `Transfer` (tag 3): anyone can push tokens into a vault.
    pub fn ix_spl_transfer(&self, from: &Pubkey, to: &Pubkey, owner: &Pubkey, amount: u64) -> Instruction {
        let mut data = vec![3u8];
        data.extend_from_slice(&amount.to_le_bytes());
        Instruction {
            program_id: TOKEN_PROGRAM,
            accounts: vec![
                AccountMeta::new(*from, false),
                AccountMeta::new(*to, false),
                AccountMeta::new_readonly(*owner, true),
            ],
            data,
        }
    }

    // ------------------------------------------------------------ scenario helpers

    /// Registered, approved agent holding `bond` in its bond vault.
    pub fn bonded_agent(&mut self, bond: u64) -> Party {
        let p = self.new_user();
        self.fund(&p.key(), bond);
        let ix = self.ix_register_agent(&p.key());
        self.send_as(&[ix], &p.kp).expect("register_agent");
        let admin = self.admin.insecure_clone();
        let ix = self.ix_set_agent_approval(&admin.pubkey(), &p.key(), true);
        self.send(&[ix], &admin, &[]).expect("approve");
        if bond > 0 {
            let ix = self.ix_deposit_bond(&p.key(), bond);
            self.send_as(&[ix], &p.kp).expect("deposit_bond");
        }
        p
    }

    /// Sender with enough USDC, a recipient, and a Funded order.
    pub fn funded_order(&mut self, id: u64, amount: u64) -> (Party, Party, Pubkey) {
        let sender = self.new_user();
        let recipient = self.new_user();
        self.fund(&sender.key(), amount * 2);
        let args = self.order_args(id, &recipient.key(), amount);
        let ix = self.ix_create_order(&sender.key(), args);
        self.send_as(&[ix], &sender.kp).expect("create_order");
        let order = order_pda(&sender.key(), id);
        (sender, recipient, order)
    }

    pub fn accept(&mut self, agent: &Party, order: &Pubkey) -> TransactionResult {
        let ix = self.ix_accept(&agent.key(), order);
        self.send_as(&[ix], &agent.kp)
    }

    pub fn mark_paid(&mut self, agent: &Party, order: &Pubkey) -> TransactionResult {
        let ix = self.ix_mark_paid(&agent.key(), order, [7u8; 32]);
        self.send_as(&[ix], &agent.kp)
    }

    /// Anyone can release/refund; use a fresh, funded stranger.
    pub fn stranger(&mut self) -> Keypair {
        let k = Keypair::new();
        self.svm.airdrop(&k.pubkey(), 10_000_000_000).unwrap();
        k
    }

    pub fn release(&mut self, order: &Pubkey) -> TransactionResult {
        let caller = self.stranger();
        let ix = self.ix_release(&caller.pubkey(), order);
        self.send(&[ix], &caller, &[])
    }

    pub fn refund(&mut self, order: &Pubkey) -> TransactionResult {
        let caller = self.stranger();
        let ix = self.ix_refund(&caller.pubkey(), order);
        self.send(&[ix], &caller, &[])
    }
}

pub struct ReleaseOverrides {
    pub agent_authority: Pubkey,
    pub agent_token: Pubkey,
    pub treasury: Pubkey,
    pub treasury_token: Pubkey,
    pub fee_payer: Pubkey,
}

impl ReleaseOverrides {
    pub fn honest(o: &Order, mint: Pubkey) -> Self {
        Self {
            agent_authority: o.agent,
            agent_token: ata(&o.agent, &mint),
            treasury: o.treasury,
            treasury_token: ata(&o.treasury, &mint),
            fee_payer: o.fee_payer,
        }
    }
}

// ------------------------------------------------------------ assertions

pub fn custom_code(res: &TransactionResult) -> Option<u32> {
    match res {
        Ok(_) => None,
        Err(f) => match &f.err {
            TransactionError::InstructionError(_, solana_instruction::error::InstructionError::Custom(c)) => Some(*c),
            _ => None,
        },
    }
}

#[track_caller]
pub fn assert_err(res: &TransactionResult, expected: u32) {
    match res {
        Ok(_) => panic!("expected error {expected}, but the transaction succeeded"),
        Err(f) => {
            let got = custom_code(res);
            assert_eq!(got, Some(expected), "wrong error: {:?}\nlogs:\n{}", f.err, f.meta.logs.join("\n"));
        }
    }
}

#[track_caller]
pub fn assert_ok(res: &TransactionResult) {
    if let Err(f) = res {
        panic!("transaction failed: {:?}\nlogs:\n{}", f.err, f.meta.logs.join("\n"));
    }
}

#[track_caller]
pub fn assert_failed(res: &TransactionResult) {
    assert!(res.is_err(), "expected the transaction to fail");
}

pub fn code(e: remit_escrow::errors::EscrowError) -> u32 {
    e.into()
}
