#!/usr/bin/env bash
# Build the escrow program with Solana platform-tools v1.57.
#
# Why not plain `cargo build-sbf` / `anchor build`? On this machine rustup
# rejects the toolchain name cargo-build-sbf tries to link
# ("invalid custom toolchain name: '1.95.0-sbpf-solana-v1.57'"), so we bypass
# rustup and put the platform-tools rustc on PATH directly.
set -euo pipefail
TOOLS_VERSION="${TOOLS_VERSION:-v1.57}"
TOOLS="$HOME/.cache/solana/$TOOLS_VERSION/platform-tools/rust/bin"
if [ ! -x "$TOOLS/rustc" ]; then
  echo "platform-tools $TOOLS_VERSION missing. Install with:" >&2
  echo "  cargo build-sbf --tools-version $TOOLS_VERSION --install-only" >&2
  exit 1
fi
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# Program keypair lives outside the repo; the build expects a copy in target/deploy (gitignored).
KEY_SRC="${PROGRAM_KEYPAIR:-$HOME/.config/remit-sol/remit_escrow-program-keypair.json}"
mkdir -p "$ROOT/target/deploy"
if [ -f "$KEY_SRC" ] && [ ! -f "$ROOT/target/deploy/remit_escrow-keypair.json" ]; then
  install -m 600 "$KEY_SRC" "$ROOT/target/deploy/remit_escrow-keypair.json"
fi
PATH="$TOOLS:$PATH" RUSTC="$TOOLS/rustc" cargo build-sbf \
  --tools-version "$TOOLS_VERSION" --no-rustup-override \
  --manifest-path "$ROOT/programs/remit_escrow/Cargo.toml"
