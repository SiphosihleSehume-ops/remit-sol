-- The same person can be a recipient of many senders: privy_user_id must not be unique.
alter table public.recipients drop constraint if exists recipients_privy_user_id_key;
create index if not exists recipients_privy_user_idx on public.recipients (privy_user_id);
