-- Pravidelné reporty zo Sales Trackeru
create table if not exists public.sales_tracker_subscriptions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  event_id text not null,
  event_title text,
  event_date timestamptz,
  send_times text[] not null,
  status text not null default 'active' check (status in ('active','paused')),
  last_sent_at timestamptz,
  created_at timestamptz not null default now(),
  unique(user_id, event_id)
);

alter table public.sales_tracker_subscriptions enable row level security;

create policy "Users can manage own subscriptions" on public.sales_tracker_subscriptions
  for all using (auth.uid() = user_id) with check (auth.uid() = user_id);
