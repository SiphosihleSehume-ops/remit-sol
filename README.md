# remit-sol

WhatsApp-first remittance from South Africa (ZAR) to Nigeria (NGN).
USDC settles on **Solana devnet** through an escrow program with bonded payout agents.
**The NGN payout is simulated.** No real money moves.

> Full setup, architecture and demo docs land in phase 5. The plan and decisions are in
> [docs/ESCROW_PLAN.md](docs/ESCROW_PLAN.md).

## Devnet deployment

| | |
|---|---|
| Program (`remit_escrow`) | [`ACtjHqptPYYC5cKDijVxrsndRjzD5JcTAZzkQWjLUXqR`](https://explorer.solana.com/address/ACtjHqptPYYC5cKDijVxrsndRjzD5JcTAZzkQWjLUXqR?cluster=devnet) |
| Program data | `HymJA2m7jQ3ig4MpLT1VHZ9nFFqvENZyUoAeZkGoPrPf` |
| Upgrade authority | `E2S34UQKCX2JwKJkSmgsDWrR5vK5RYoSaQ5P64TS7kvD` |
| Deploy tx | [`21cPYTmX…bXry`](https://explorer.solana.com/tx/21cPYTmXbnVMnY7WHfCy7t3XYSCvydxkwcqdrdnFsrLxopNuxgH8yenJbPYy1vaZPycXpXZfnibQfioQcfSSbXry?cluster=devnet) (slot 526,983,555) |
| Deployed binary sha256 | `01825efcfb450c33933f0b47ae8622c9be60b103d21ca6530d76799b9a1f8896` (matches `npm run program:build` at commit `663465e`) |
| Config account | [`BxNWchqQxDLcJokWdy27pZHGVYjWBwJWhJZKz7DPDAmo`](https://explorer.solana.com/address/BxNWchqQxDLcJokWdy27pZHGVYjWBwJWhJZKz7DPDAmo?cluster=devnet) |
| `initialize_config` tx | [`4TcfxYsm…Kt1P`](https://explorer.solana.com/tx/4TcfxYsmsMnL6jecdfd3N36dDA6wMiyNWuoKmGEa26xWHuimU2Cc7jouFkoRGyoAf8ttsiu6eSttTpwvoLo8Kt1P?cluster=devnet) (finalized) |
| USDC mint (Circle devnet) | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |

Role keys (separate, enforced on-chain):

| Role | Address |
|---|---|
| Admin | `2KXUeQzTbCa9sRhNpJJymrnYRJSG7YTNXRBPUtuXURZ8` |
| Arbiter | `4AhcQuwbXBj3CXjRqcuptBmQYJ6fXnQboPhvCJNnQTG5` |
| Risk signer | `5BNtAUmvzm5ww5nee2ux7mLRkQ4Kxs1TmiJCFEMUkrGt` |
| Fee payer | `B1ZfQ44fi4iYPLr2VEdgiRvnKNg9oVGyvaDvHG6ww1zV` |
| Treasury | `Ebju4uUuEHXpX5UqA5dwAZx6tsPQY6qr6SWM1cPNny5x` |

Demo settings (admin can change all but the mint): 2% fee on top, 10% agent penalty,
R18 = $1 and R1 = ₦45 (simulated, valid 24 h after each `set_rates`), high-value limit
55.56 USDC (≈ R1,000), 15 min to accept, 30 min to pay out, 1 h to dispute.

## Build, test, deploy

```bash
npm run program:build     # SBF build (platform-tools v1.57)
cargo test -p remit_escrow # 53 LiteSVM tests
npm run test:ts           # fee-payer policy, PIN, sponsor service, quote maths
npm run program:idl && npm run program:client   # IDL + Codama client
npm run devnet:deploy && npm run devnet:init    # needs ~5.5 devnet SOL on the upgrade authority
```

Keys live in `~/.config/remit-sol/` (outside the repo, mode 600) and are never committed.
