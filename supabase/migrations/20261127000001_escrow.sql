-- Escrow program integration (phase 4).
-- * tx_intents: messages the server built and will co-sign exactly once.
-- * conversations: the PIN is entered on a web page, never in chat.
-- * transactions: link each quote to its on-chain order.

-- ---------- sponsored-transaction intents ----------
create table public.tx_intents (
  id                uuid primary key,
  user_id           uuid not null references public.users(id) on delete cascade,
  action            text not null check (action in (
                      'create_order','accept_order','mark_paid','confirm_receipt',
                      'dispute','register_agent','deposit_bond','withdraw_bond')),
  message_hash      text not null check (message_hash ~ '^[0-9a-f]{64}$'), -- sha256 of message bytes
  needs_risk_signer boolean not null default false,
  ref               text,
  expires_at        timestamptz not null,
  used_at           timestamptz,
  created_at        timestamptz not null default now(),
  unique (user_id, message_hash)
);
create index tx_intents_expires_idx on public.tx_intents (expires_at);

-- Atomically consume an intent. Exactly one caller gets `true`.
create or replace function public.consume_intent(p_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare n int;
begin
  update tx_intents set used_at = now()
   where id = p_id and used_at is null and expires_at > now();
  get diagnostics n = row_count;
  return n = 1;
end $$;

-- ---------- conversations: no PIN state in chat ----------
update public.conversations set current_state = 'idle' where current_state = 'awaiting_pin';
alter table public.conversations drop constraint if exists conversations_current_state_check;
alter table public.conversations add constraint conversations_current_state_check
  check (current_state in ('idle','awaiting_confirm','awaiting_stepup'));

-- ---------- transactions <-> on-chain order ----------
alter table public.transactions
  add column order_id      bigint,          -- u64 seed chosen by the server
  add column order_address text unique,     -- order PDA
  add column onchain_state text check (onchain_state in
    ('funded','accepted','paid','released','refunded','disputed'));
create unique index transactions_sender_order_id_uniq on public.transactions (sender_id, order_id)
  where order_id is not null;

-- Recipients need their own wallet to sign confirm_receipt.
alter table public.recipients
  add column privy_user_id text unique;

-- ---------- security ----------
alter table public.tx_intents enable row level security;
revoke all on public.tx_intents from anon, authenticated;
revoke all on function public.consume_intent(uuid) from public, anon, authenticated;
grant execute on function public.consume_intent(uuid) to service_role;
