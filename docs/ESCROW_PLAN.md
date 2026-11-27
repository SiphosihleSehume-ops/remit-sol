# Escrow program plan (approved 2026-11-27)

ZAR → NGN on Solana **devnet only**. USDC moves on-chain; the NGN payout is simulated.
Program: `programs/remit_escrow` (Anchor `=1.2.2`, platform-tools v1.57).
Program ID: `ACtjHqptPYYC5cKDijVxrsndRjzD5JcTAZzkQWjLUXqR` (keypair backed up outside the repo).

## Roles (separate keys, enforced on-chain)

| Role | Does |
|---|---|
| Upgrade authority | Only key that can `initialize_config` |
| Admin | Sets fee, penalty, rates, rate max age, high-value limit, windows, treasury, arbiter, risk signer, fee payer; approves agents |
| Sender | Signs `create_order` (escrows amount + fee) |
| Recipient | Signs `confirm_receipt` (phase 2) |
| Payout agent | Bonds USDC, `accept_order`, `mark_paid` |
| Arbiter | `resolve_dispute` (phase 2) |
| Risk signer | Co-signs orders above the high-value limit (phase 2) |
| Fee payer | Pays tx fees and rent; receives rent back when vaults close |

Admin, arbiter, risk signer and fee payer must be four distinct keys. No role key
may be a sender, recipient or agent.

## Decisions

- **Fee on top.** `fee = floor(amount * fee_bps / 10_000)`, `fee_bps = 200`, USDC base units.
  The vault holds `amount + fee`. Only the high-value limit is a USDC amount in config.
- **Penalty** = `floor(amount * penalty_bps / 10_000)`, `penalty_bps = 1000`, excluding the fee.
  Taken from the agent's bond when an accepted order times out.
- **Windows** (admin-set, not sender-set):
  `accept_deadline = created_at + accept_window`, `pay_deadline = accepted_at + pay_window`.
- **Boundaries:** accept / mark_paid need `now <= deadline`; refund needs `now > deadline`;
  dispute needs `now <= paid_at + dispute_window`; release needs `now > paid_at + dispute_window`.
- **Snapshots on each order:** fee, penalty, pay window, dispute window, mint, treasury, fee payer, both rates.
  Admin changes never affect open orders. The mint is immutable after init.
- **create_order** takes expected rates and `fee_bps`, rejects mismatches and stale rates
  (`now > rates_updated_at + rate_max_age`).
- **Agent ≠ sender/recipient.** Arbiter (and every role key) ≠ any order party.
- **confirm_receipt / release** require state `Paid`, never `Disputed`. Unresolved disputes stay locked.
- **Vault closure:** anyone can push tokens into a vault, so every final path sweeps the
  whole balance first: surplus → treasury on release, → sender on refund. Vault rent → stored fee payer.
- **Permissionless calls** (release, refund) validate every destination against the order,
  and create a missing destination ATA (paid by the caller).
- Order accounts are kept after the final state as an on-chain receipt (and so a finished
  order ID can't be reused). Only vaults are closed.
- **Off-chain only:** PINs, phone numbers and phone hashes never go on-chain. The PIN is
  entered on a web page and gates *our fee payer's signature*. It is not enforced on-chain.
  The risk signer co-signs only after a fresh second factor.

## Phases

1. **Program core** — config, agents, bonds, create, accept, mark_paid, release, refund. ✅ `4e0d8aa`
2. **Disputes + risk** — confirm_receipt, dispute, resolve_dispute (agent or sender only), risk signer above the limit. ✅ `0b3aef5`
3. **Devnet deploy** — program, config and signatures in README. ✅
4. Codama client, web demo, fee-payer service (checks every instruction, rate-limits users),
   scheduled release/refund job; pregenerate recipient Privy wallets by phone.
5. README (incl. PIN caveat), `.env.example`, demo video (< 3 min), live demo link; WhatsApp if time remains.

Each phase: stop, show test output, commit. Tests for each safeguard land with its instruction.

## Frontend connection (phase 4)

The browser never talks to the program directly. The server builds each transaction
(Codama client + @solana/kit), the user's Privy embedded wallet signs it, and the server
re-checks every instruction, the PIN, limits and rate limits before adding the fee-payer
(and, for high value, risk-signer) signature and submitting. Supabase mirrors order state
for fast pages; the on-chain order account is the source of truth. Users never see
"wallet", "SOL" or addresses; on-chain states map to plain labels
(Funded → "Finding a payout agent", Paid → recipient: "Did you receive ₦…?").

## Build & test

```bash
npm run program:build   # scripts/build-program.sh (platform-tools v1.57, bypasses rustup)
cargo test -p remit_escrow
```

`anchor build` / plain `cargo build-sbf` currently fail here with
`invalid custom toolchain name: '1.95.0-sbpf-solana-v1.57'` (rustup rejects the name);
the build script avoids rustup. IDL generation for Codama is a phase 4 task.
