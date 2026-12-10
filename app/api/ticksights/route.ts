import { NextRequest, NextResponse } from "next/server";
import { createClient as createServiceClient, type SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

const TICKSIGHTS_KEY = process.env.TICKSIGHTS_API_KEY!;
const BASE = "https://api.ticksights.com";
const headers = {
  "Authorization": `Bearer ${TICKSIGHTS_KEY}`,
  "Accept": "application/json",
};

const CACHE_FRESH_MS = 60 * 60 * 1000;
const CACHE_MAX_MS = 24 * 60 * 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Najbližšia polnoc v Europe/Bratislava (pre "Daily" limit)
function nextMidnightBratislava(now = new Date()): Date {
  const dtf = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Bratislava",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
  const parts = Object.fromEntries(dtf.formatToParts(now).map(p => [p.type, p.value]));
  const asUTC = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) + 1, 0, 0, 0);
  const guess = new Date(asUTC);
  const p2 = Object.fromEntries(dtf.formatToParts(guess).map(p => [p.type, p.value]));
  const localAtGuess = Date.UTC(Number(p2.year), Number(p2.month) - 1, Number(p2.day), Number(p2.hour), Number(p2.minute), Number(p2.second));
  const offset = localAtGuess - asUTC;
  return new Date(asUTC - offset);
}

// Po 429 nastav circuit breaker podľa reset hlavičiek; fallback: +1h (hourly) / najbližšia polnoc (daily, Europe/Bratislava)
async function setBreaker(supabaseService: SupabaseClient, res: Response, body: string, key = "ticksights") {
  const isHourly = /hourly/i.test(body);
  const isDaily = /daily/i.test(body);
  const resetHeader = isHourly
    ? res.headers.get("x-ratelimit-hourly-reset")
    : res.headers.get("x-ratelimit-daily-reset");

  let blockedUntil: Date | null = null;
  const ts = resetHeader !== null ? Number(resetHeader) : NaN;
  if (Number.isFinite(ts) && ts > 0) {
    blockedUntil = new Date(ts < 1e12 ? ts * 1000 : ts);
  }
  if (!blockedUntil) {
    blockedUntil = isDaily ? nextMidnightBratislava() : new Date(Date.now() + 60 * 60 * 1000);
  }

  await supabaseService.from("ticksights_state").upsert({
    key,
    blocked_until: blockedUntil.toISOString(),
  });
}

export async function POST(request: NextRequest) {
  // 1) AUTH - na úplný začiatok, pred search mode aj čítaním eventId
  const sessionSupabase = await createClient();
  const { data: { user } } = await sessionSupabase.auth.getUser();

  if (!user) {
    console.log("[ticksights] 401 unauth x-forwarded-for:", request.headers.get("x-forwarded-for"), "user-agent:", request.headers.get("user-agent"));
    return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });
  }

  const { eventId, search } = await request.json();

  const supabaseService = createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  // Search mode
  if (search) {
    const res = await fetch(`${BASE}/events?limit=20&sort=date_asc`, { headers });
    const data = await res.json();
    // Filter by title/performer
    const filtered = (data.events ?? []).filter((e: any) =>
      e.title?.toLowerCase().includes(search.toLowerCase()) ||
      e.Performer?.toLowerCase().includes(search.toLowerCase())
    );
    return NextResponse.json({ events: filtered });
  }

  if (!eventId) return NextResponse.json({ error: "Event ID je povinný" }, { status: 400 });

  const { data: sub } = await supabaseService
    .from("subscriptions").select("status, plan").eq("user_id", user.id).single();
  const { data: profile } = await supabaseService
    .from("profiles").select("role").eq("id", user.id).single();

  const isPro = sub?.plan === "pro" || sub?.plan === "yearly" || sub?.plan === "scale" || sub?.plan === "pro_max" || sub?.status === "trialing";
  const isScale = sub?.plan === "scale" || sub?.plan === "pro_max";
  const isAdmin = profile?.role === "admin";

  console.log("[ticksights] user:", user?.id, user?.email);
  console.log("[ticksights] isPro:", isPro, "isAdmin:", isAdmin);

  // Očistené event ID (rovnaké ako pre volanie TickSights)
  let id = eventId.toString().trim();
  const urlMatch = id.match(/\/(\d{6,})/);
  if (urlMatch) id = urlMatch[1];

  const now = Date.now();

  // 3) Circuit breaker check
  const { data: stateRow } = await supabaseService
    .from("ticksights_state").select("blocked_until").eq("key", "ticksights").maybeSingle();
  const blockedUntilMs = stateRow?.blocked_until ? new Date(stateRow.blocked_until).getTime() : 0;
  const breakerActive = blockedUntilMs > now;

  // 3) Blok pre /sales/development
  const { data: devStateRow } = await supabaseService
    .from("ticksights_state").select("blocked_until").eq("key", "development").maybeSingle();
  const devBlockedUntilMs = devStateRow?.blocked_until ? new Date(devStateRow.blocked_until).getTime() : 0;
  const fetchDev = devBlockedUntilMs <= now;

  // 2) Cache check
  const { data: cacheRow } = await supabaseService
    .from("ticksights_cache").select("payload, fetched_at").eq("event_id", id).maybeSingle();
  const cacheAgeMs = cacheRow?.fetched_at ? now - new Date(cacheRow.fetched_at).getTime() : Infinity;

  // Fresh cache -> vráť hneď, bez TickSights a bez započítania do usage
  if (cacheRow && cacheAgeMs < CACHE_FRESH_MS) {
    console.log("[ticksights] cache hit (fresh):", id);
    return NextResponse.json(cacheRow.payload);
  }

  // Breaker aktívny -> použi (stale) cache alebo 503, bez volania TickSights
  if (breakerActive) {
    if (cacheRow && cacheAgeMs < CACHE_MAX_MS) {
      console.log("[ticksights] breaker active, serving stale:", id);
      return NextResponse.json({ ...cacheRow.payload, stale: true });
    }
    console.log("[ticksights] breaker active, no cache:", id);
    return NextResponse.json({ error: "TickSights dočasne nedostupný (limit), skúste neskôr" }, { status: 503 });
  }

  // 5) Usage limit + log (len keď reálne voláme TickSights)
  const limit = (isPro || isAdmin) ? 20 : 1;
  const since = new Date(now - ONE_DAY_MS).toISOString();
  const { data: usage } = await supabaseService
    .from("sales_tracker_usage")
    .select("searched_at")
    .eq("user_id", user.id)
    .gte("searched_at", since)
    .order("searched_at", { ascending: true })
    .limit(limit);

  if (usage && usage.length >= limit) {
    const oldest = new Date(usage[0].searched_at);
    const nextSearch = new Date(oldest.getTime() + ONE_DAY_MS);
    const nextSearchTime = nextSearch.toLocaleTimeString("sk-SK", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Bratislava" });

    return NextResponse.json({
      error: `Denný limit vyhľadávaní vyčerpaný. Ďalšie vyhľadávanie možné od ${nextSearchTime}.`,
      limitReached: true
    }, { status: 429 });
  }

  const { error: insertError } = await supabaseService.from("sales_tracker_usage").insert({
    user_id: user.id,
    date: new Date().toISOString().split("T")[0],
    searched_at: new Date().toISOString(),
    email: user.email,
  });
  console.log("[ticksights] insert error:", insertError);

  try {
    const eventRes = await fetch(`${BASE}/event/${id}`, { headers });

    // 4) Auto-add len keď GET vráti 404 (a breaker nie je aktívny)
    if (eventRes.status === 404) {
      try {
        const addRes = await fetch(`${BASE}/event`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ eventID: parseInt(id), marketplace: 1 }) // 1 = Viagogo
        });
        const addRaw = await addRes.text().catch(() => "");
        console.log("[ticksights] auto-add:", addRes.status, addRaw.slice(0, 200));
        if (addRes.status === 429) await setBreaker(supabaseService, addRes, addRaw);
        if (addRes.ok) {
          return NextResponse.json({ error: "Event bol zaregistrovaný na sledovanie, skúste znova neskôr" }, { status: 202 });
        }
      } catch (e) {
        console.log("[ticksights] auto-add failed:", e);
      }
      return NextResponse.json({ error: "Event nenájdený" }, { status: 404 });
    }

    // 6) Statusy z TickSights
    if (!eventRes.ok) {
      const raw = await eventRes.text().catch(() => "");
      console.log("[ticksights] event fetch failed:", eventRes.status, raw.slice(0, 500));

      if (eventRes.status === 401 || eventRes.status === 403) {
        console.log("[ticksights] TickSights 401/403 x-forwarded-for:", request.headers.get("x-forwarded-for"), "user-agent:", request.headers.get("user-agent"));
        return NextResponse.json({ error: `TickSights ${eventRes.status}` }, { status: 502 });
      }

      if (eventRes.status === 429) {
        await setBreaker(supabaseService, eventRes, raw);
        if (cacheRow && cacheAgeMs < CACHE_MAX_MS) {
          return NextResponse.json({ ...cacheRow.payload, stale: true });
        }
        return NextResponse.json({ error: "TickSights limit vyčerpaný, skúste neskôr" }, { status: 503 });
      }

      // 5xx a ostatné -> stale cache alebo 502
      if (cacheRow && cacheAgeMs < CACHE_MAX_MS) {
        return NextResponse.json({ ...cacheRow.payload, stale: true });
      }
      return NextResponse.json({ error: `TickSights ${eventRes.status}` }, { status: 502 });
    }

    // 2) Log limity (len tieto hlavičky) + krátky blok pri nízkom dennom zvyšku
    const tier = eventRes.headers.get("x-ratelimit-license-tier");
    const dailyRemaining = eventRes.headers.get("x-ratelimit-daily-remaining");
    const hourlyRemaining = eventRes.headers.get("x-ratelimit-hourly-remaining");
    console.log("[ticksights] ratelimit tier:", tier, "daily-remaining:", dailyRemaining, "hourly-remaining:", hourlyRemaining);

    const dailyRemainingNum = dailyRemaining !== null ? Number(dailyRemaining) : NaN;
    if (Number.isFinite(dailyRemainingNum) && dailyRemainingNum < 5) {
      const resetHeader = eventRes.headers.get("x-ratelimit-daily-reset");
      const resetTs = resetHeader !== null ? Number(resetHeader) : NaN;
      const blockedUntil = Number.isFinite(resetTs) && resetTs > 0
        ? new Date(resetTs < 1e12 ? resetTs * 1000 : resetTs)
        : nextMidnightBratislava();
      await supabaseService.from("ticksights_state").upsert({ key: "ticksights", blocked_until: blockedUntil.toISOString() });
      console.log("[ticksights] daily-remaining < 5, block until:", blockedUntil.toISOString());
    }

    // 3) /sales/development volaj len ak nie je zablokovaný
    const devPromise: Promise<Response | null> = fetchDev
      ? fetch(`${BASE}/event/${id}/sales/development`, { headers })
      : Promise.resolve(null);
    const [avgPriceRes, salesRes, devRes] = await Promise.all([
      fetch(`${BASE}/event/${id}/avgprice`, { headers }),
      fetch(`${BASE}/event/${id}/sales?limit=50`, { headers }),
      devPromise,
    ]);

    const [event, avgPrice, salesData] = await Promise.all([
      eventRes.json(),
      avgPriceRes.ok ? avgPriceRes.json() : [],
      salesRes.ok ? salesRes.json() : { sales: [] },
    ]);

    let development: any[] = [];
    if (devRes) {
      if (devRes.status === 429) {
        await setBreaker(supabaseService, devRes, await devRes.text().catch(() => ""), "development");
        console.log("[ticksights] development 429, blocked until daily reset");
      } else if (devRes.ok) {
        const devData = await devRes.json();
        development = devData.points ?? [];
      }
    }

    const result = {
      event,
      avgPrice,
      sales: salesData.sales ?? [],
      total_count: salesData.total_count ?? 0,
      development,
    };

    // 2) Ulož celý vracaný objekt do cache
    await supabaseService.from("ticksights_cache").upsert({
      event_id: id,
      payload: result,
      fetched_at: new Date().toISOString(),
    });

    return NextResponse.json(result);
  } catch {
    return NextResponse.json({ error: "Chyba servera" }, { status: 500 });
  }
}
