//! `anchor idl build` without the anchor CLI (which can't link the
//! platform-tools toolchain on this machine). Uses Anchor's own IdlBuilder,
//! which compiles the program for the host with `--features idl-build`.
//!
//!   cargo run -p idl-gen            # writes idl/remit_escrow.json
use std::path::PathBuf;

fn main() -> anyhow::Result<()> {
    // `cargo run` sets RUSTUP_TOOLCHAIN; IdlBuilder then runs `rustup toolchain
    // install` (which can update the user's toolchain) and passes a malformed
    // `+{toolchain}` arg to cargo. Clearing it makes it use the default cargo.
    std::env::remove_var("RUSTUP_TOOLCHAIN");
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..").canonicalize()?;
    let idl = anchor_lang_idl::build::IdlBuilder::new()
        .program_path(root.join("programs/remit_escrow"))
        .resolution(true)
        .skip_lint(false)
        .build()?;
    let out = root.join("idl/remit_escrow.json");
    std::fs::write(&out, serde_json::to_string_pretty(&idl)? + "\n")?;
    println!(
        "wrote {} ({} instructions, {} accounts, {} errors)",
        out.display(),
        idl.instructions.len(),
        idl.accounts.len(),
        idl.errors.len()
    );
    Ok(())
}
