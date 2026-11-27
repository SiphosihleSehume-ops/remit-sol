#!/usr/bin/env bash
# Deploy (or upgrade) remit_escrow on devnet, then fund the fee payer and admin.
# Keys come from ~/.config/remit-sol (outside the repo). Only public keys print.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
KEYS="${REMIT_KEY_DIR:-$HOME/.config/remit-sol}"
URL="${SOLANA_RPC_URL:-https://api.devnet.solana.com}"
UA="$KEYS/upgrade-authority.json"
PROGRAM_KP="$KEYS/remit_escrow-program-keypair.json"
SO="$ROOT/target/deploy/remit_escrow.so"
S="solana -u $URL -k $UA"

[ -f "$SO" ] || { echo "missing $SO: run npm run program:build" >&2; exit 1; }
PROGRAM_ID="$(solana-keygen pubkey "$PROGRAM_KP")"
UA_PUB="$(solana-keygen pubkey "$UA")"
echo "program            $PROGRAM_ID"
echo "upgrade authority  $UA_PUB  balance: $($S balance)"

# On failure the CLI prints the buffer address; close it to recover its SOL:
#   solana -u devnet -k ~/.config/remit-sol/upgrade-authority.json program close <BUFFER> --bypass-warning
# Program data + a temporary buffer of the same size (refunded after deploy).
NEED_LAMPORTS=$(( $($S rent "$(( $(stat -c %s "$SO") + 45 ))" --lamports | grep -oE '[0-9]+' | head -1) * 2 + 50000000 ))
HAVE_LAMPORTS=$($S balance --lamports | awk '{print $1}')
if [ "$HAVE_LAMPORTS" -lt "$NEED_LAMPORTS" ]; then
  echo "need ~$(( NEED_LAMPORTS / 1000000000 )).$(( NEED_LAMPORTS % 1000000000 / 10000000 )) SOL on $UA_PUB before deploying" >&2
  exit 1
fi

$S program deploy "$SO" \
  --program-id "$PROGRAM_KP" \
  --upgrade-authority "$UA" \
  --use-tpu-client \
  --max-sign-attempts 100 \
  --with-compute-unit-price 10000

$S program show "$PROGRAM_ID"

# Fund the operational keys from what is left (buffer rent is refunded).
for pair in "fee-payer:1" "admin:0.1"; do
  name="${pair%%:*}"; amt="${pair##*:}"
  to="$(solana-keygen pubkey "$KEYS/$name.json")"
  bal=$($S balance "$to" --lamports | awk '{print $1}')
  if [ "$bal" -lt 50000000 ]; then
    $S transfer --allow-unfunded-recipient "$to" "$amt"
  fi
  echo "$name $to balance: $($S balance "$to")"
done
