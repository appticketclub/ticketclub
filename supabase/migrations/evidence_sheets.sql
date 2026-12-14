-- Alternate evidence storage: user's own Google Sheet link
create table if not exists public.evidence_sheets (
  user_id uuid primary key references auth.users(id) on delete cascade,
  sheet_url text not null,
  sheet_id text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.evidence_sheets enable row level security;

create policy "Users can manage own sheet" on public.evidence_sheets
for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
