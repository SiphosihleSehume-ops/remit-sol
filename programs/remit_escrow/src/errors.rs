use anchor_lang::prelude::*;

#[error_code]
pub enum EscrowError {
    #[msg("Signer is not the program upgrade authority")]
    NotUpgradeAuthority,
    #[msg("Program data account does not belong to this program")]
    WrongProgramData,
    #[msg("Signer is not the admin")]
    NotAdmin,
    #[msg("Fee payer does not match the configured fee payer")]
    WrongFeePayer,
    #[msg("Mint does not match")]
    WrongMint,
    #[msg("Fee exceeds the maximum")]
    FeeTooHigh,
    #[msg("Penalty exceeds the maximum")]
    PenaltyTooHigh,
    #[msg("Rate must be positive")]
    InvalidRate,
    #[msg("Window or age must be positive")]
    InvalidWindow,
    #[msg("Amount must be positive")]
    InvalidAmount,
    #[msg("Role key must be set")]
    InvalidRoleKey,
    #[msg("Admin, arbiter, risk signer and fee payer must be different keys")]
    RoleKeysNotDistinct,
    #[msg("Arithmetic overflow")]
    MathOverflow,

    #[msg("Rates are stale")]
    StaleRate,
    #[msg("Rates do not match the expected rates")]
    RateMismatch,
    #[msg("Fee does not match the expected fee")]
    FeeMismatch,
    #[msg("Amount is above the high-value limit and needs the risk signer")]
    RiskSignerRequired,
    #[msg("Invalid recipient")]
    InvalidRecipient,
    #[msg("A privileged role key cannot be an order party")]
    RoleKeyAsParty,

    #[msg("Agent is not approved")]
    AgentNotApproved,
    #[msg("Agent cannot be the sender or recipient of the order")]
    AgentIsParty,
    #[msg("Not enough unreserved bond")]
    InsufficientBond,
    #[msg("Signer is not the assigned agent")]
    NotAssignedAgent,
    #[msg("Proof hash must not be empty")]
    EmptyProof,

    #[msg("Order is not in the required state")]
    InvalidState,
    #[msg("Deadline has passed")]
    DeadlinePassed,
    #[msg("Deadline has not passed yet")]
    DeadlineNotReached,
    #[msg("Dispute window is still open")]
    DisputeWindowOpen,
    #[msg("Vault holds less than the order owes")]
    VaultShortfall,
    #[msg("Agent accounts are required for this refund")]
    AgentAccountsRequired,
    #[msg("Bond vault does not belong to the agent")]
    WrongBondVault,

    #[msg("Risk signer does not match the configured risk signer")]
    WrongRiskSigner,
    #[msg("Signer is not the order's recipient")]
    NotRecipient,
    #[msg("Only the sender or recipient can dispute")]
    NotOrderParty,
    #[msg("Dispute window has closed")]
    DisputeWindowClosed,
    #[msg("Signer is not the arbiter")]
    NotArbiter,
    #[msg("Arbiter cannot be the sender, recipient or agent")]
    ArbiterIsParty,
}
