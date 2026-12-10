-- TickSights cache (payload of a successful /event/{id} lookup)
create table if not exists ticksights_cache (
  event_id text primary key,
  payload jsonb not null,
  fetched_at timestamptz not null default now()
);

-- TickSights circuit breaker state
create table if not exists ticksights_state (
  key text primary key,
  blocked_until timestamptz
);

-- Lock down: access only via service-role client (no policies)
alter table ticksights_cache enable row level security;
alter table ticksights_state enable row level security;
