-- Price alerts for Sales Tracker (Pro / Scale only)
create table if not exists public.price_alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  event_id text not null,
  event_title text,
  event_date timestamptz,
  alert_type text not null check (alert_type in ('price_drop_pct','price_rise_pct','price_below','price_above','volume_spike')),
  threshold numeric not null,
  baseline_value numeric,
  status text not null default 'active' check (status in ('active','triggered','paused')),
  last_checked_at timestamptz,
  last_value numeric,
  triggered_at timestamptz,
  created_at timestamptz not null default now()
);

alter table public.price_alerts enable row level security;

create policy "Users can manage own alerts" on public.price_alerts
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);

create index if not exists price_alerts_event_id_idx on public.price_alerts(event_id) where status = 'active';
