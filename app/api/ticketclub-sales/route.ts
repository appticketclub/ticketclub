import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

const TICKETCLUB_API_KEY = process.env.TICKETCLUB_API_KEY;
const BASE = "https://sales-api.ticketclub.vip";
const TIMEOUT_MS = 4 * 60 * 1000; // 4 minúty — nový event sa na ich strane môže načítavať 1-2 min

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
    if (res.status === 404) {
      // event_not_found
      return NextResponse.json({ error: "Pre tento event zatiaľ nie sú dáta", retryable: true }, { status: 404 });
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
