import { NextRequest, NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

const TICKETCLUB_API_KEY = process.env.TICKETCLUB_API_KEY;
const BASE = "https://sales-api.ticketclub.vip";
const TIMEOUT_MS = 4 * 60 * 1000; // 4 minúty — nový event sa na ich strane môže načítavať 1-2 min
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

// Extrakcia event ID z URL alebo priamo z eventId (rovnako ako frontend)
function extractEventId(value: string): string | null {
  const s = String(value).trim();
  const urlMatch = s.match(/E-(\d+)/i) || s.match(/\/(\d{7,})/);
  if (urlMatch) return urlMatch[1];
  // Ak prišlo priamo ID
  if (/^\d+$/.test(s)) return s;
  return null;
}

export async function POST(request: NextRequest) {
  // AUTH - ako prvý krok
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });
  }

  // Usage limit - zdieľané počítadlo s TickSights fallbackom (tabuľka sales_tracker_usage)
  const supabaseService = createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  const { data: sub } = await supabaseService
    .from("subscriptions").select("status, plan").eq("user_id", user.id).single();
  const { data: profile } = await supabaseService
    .from("profiles").select("role").eq("id", user.id).single();

  const isPro = sub?.plan === "pro" || sub?.plan === "scale";
  const isAdmin = profile?.role === "admin";

  // Free limit (1/24h) - kontroluj LEN ak user nie je Pro ani admin
  if (!isPro && !isAdmin) {
    const since = new Date(Date.now() - ONE_DAY_MS).toISOString();
    const { data: usage } = await supabaseService
      .from("sales_tracker_usage")
      .select("searched_at")
      .eq("user_id", user.id)
      .gte("searched_at", since)
      .order("searched_at", { ascending: true })
      .limit(1);

    if (usage && usage.length >= 1) {
      const oldest = new Date(usage[0].searched_at);
      const nextSearch = new Date(oldest.getTime() + ONE_DAY_MS);
      const nextSearchTime = nextSearch.toLocaleTimeString("sk-SK", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Bratislava" });

      return NextResponse.json({
        error: `Denný limit vyhľadávaní vyčerpaný. Ďalšie vyhľadávanie možné od ${nextSearchTime}.`,
        limitReached: true,
        retryable: false,
      }, { status: 429 });
    }
  }

  const body = await request.json().catch(() => ({}));
  const { url, eventId } = body ?? {};

  const raw = eventId != null ? String(eventId) : (url != null ? String(url) : "");
  const id = extractEventId(raw);

  if (!id) {
    return NextResponse.json({ error: "Neplatný odkaz, vložte celý Viagogo odkaz na event", retryable: false }, { status: 400 });
  }

  if (!TICKETCLUB_API_KEY) {
    console.log("[ticketclub-sales] chýba TICKETCLUB_API_KEY (prítomný:", !!TICKETCLUB_API_KEY, ")");
    return NextResponse.json({ error: "TicketClub API: chyba autorizácie", retryable: true }, { status: 502 });
  }

  const target = `${BASE}/v1/sales?event=${encodeURIComponent(id)}&member=${encodeURIComponent(user.id)}`;

  // Zápis usage - len pre free userov (po prejdení limitu), aby sa počítal za pokus o vyhľadanie
  if (!isPro && !isAdmin) {
    const { error: insertError } = await supabaseService.from("sales_tracker_usage").insert({
      user_id: user.id,
      date: new Date().toISOString().split("T")[0],
      searched_at: new Date().toISOString(),
      email: user.email,
    });
    console.log("[ticketclub-sales] insert error:", insertError);
  }

  try {
    const res = await fetch(target, {
      headers: {
        // Kľúč posielame v oboch hlavičkách naraz
        "Authorization": `Bearer ${TICKETCLUB_API_KEY}`,
        "x-api-key": TICKETCLUB_API_KEY,
        "Accept": "application/json",
      },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.ok) {
      const data = await res.json();
      return NextResponse.json(data);
    }

    // Loguj len status a skrátené telo, nikdy API kľúč ani cookies
    const rawBody = await res.text().catch(() => "");
    console.log("[ticketclub-sales] upstream:", res.status, rawBody.slice(0, 300));

    let code = "";
    try { code = JSON.parse(rawBody)?.error ?? ""; } catch { /* nie je JSON */ }

    if (res.status === 400) {
      // invalid_event
      return NextResponse.json({ error: "Neplatný odkaz, vložte celý Viagogo odkaz na event", retryable: false }, { status: 400 });
    }
    if (res.status === 401) {
      // unauthorized
      return NextResponse.json({ error: "TicketClub API: chyba autorizácie", retryable: true }, { status: 502 });
    }
    if (res.status === 404 || code === "event_not_found") {
      // 404 - event nemá dáta - toto NIE JE zlyhanie servera, fallback nemá zmysel
      return NextResponse.json({ error: "❌ Pro tento event jsem nenašel data prodejů.", retryable: false }, { status: 404 });
    }
    if (res.status === 429) {
      if (code === "member_daily_limit") {
        return NextResponse.json({ error: "Vyčerpal si denný limit vyhľadávaní (10/24h)", retryable: false }, { status: 429 });
      }
      // global_daily_limit / queue_full / rate_limited
      return NextResponse.json({ error: "TicketClub Sales Tracker je momentálne preťažený", retryable: true }, { status: 503 });
    }
    if (res.status === 503) {
      // temporarily_unavailable
      return NextResponse.json({ error: "TicketClub Sales Tracker je dočasne nedostupný", retryable: true }, { status: 503 });
    }
    if (res.status === 502 || res.status === 504 || res.status === 500) {
      // fetch_failed / timeout / internal_error
      return NextResponse.json({ error: "TicketClub Sales Tracker neodpovedá", retryable: true }, { status: 502 });
    }

    // Ostatné neočakávané chyby
    return NextResponse.json({ error: "TicketClub Sales Tracker neodpovedá", retryable: true }, { status: 502 });
  } catch (err: any) {
    // Rozlíš timeout od bežnej sieťovej chyby
    if (err?.name === "TimeoutError" || err?.name === "AbortError") {
      return NextResponse.json({ error: "TicketClub Sales Tracker spracováva event dlhšie než zvyčajne, skúste znova neskôr", retryable: true }, { status: 502 });
    }
    // network error / exception
    return NextResponse.json({ error: "Chyba spojenia s TicketClub API", retryable: true }, { status: 502 });
  }
}
