create table if not exists public.paiements_ligdicash (
  transaction_id text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  order_ids text[] not null,
  amount bigint not null check (amount > 0),
  currency text not null default 'XOF' check (currency = 'XOF'),
  status text not null default 'pending' check (status in ('pending', 'completed', 'notcompleted')),
  token text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.paiements_ligdicash enable row level security;

revoke all on public.paiements_ligdicash from anon;
grant select on public.paiements_ligdicash to authenticated;

create policy "Users can read their own LigdiCash payments"
  on public.paiements_ligdicash
  for select
  to authenticated
  using (auth.uid() = user_id);