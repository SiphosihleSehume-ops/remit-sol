-- Login is by email code for now (Privy SMS does not cover +27 / +234).
-- Phone numbers stay for WhatsApp, but are optional and unverified until
-- WhatsApp verification ships.
alter table public.users alter column phone_number drop not null;
alter table public.users add column if not exists phone_verified boolean not null default false;
create unique index if not exists users_email_uniq on public.users (lower(email)) where email is not null;

-- Recipients are identified by email (their pregenerated Privy wallet is keyed
-- on it); phone becomes optional contact info for WhatsApp notifications.
alter table public.recipients add column if not exists email text
  check (email is null or email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$');
create unique index if not exists recipients_user_email_uniq on public.recipients (user_id, lower(email)) where email is not null;
