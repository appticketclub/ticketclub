import { NextRequest, NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

const TICKETCLUB_API_KEY = process.env.TICKETCLUB_API_KEY;
const BASE = "https://sales-api.ticketclub.vip";

const VALID_TYPES = ["price_drop_pct", "price_rise_pct", "price_below", "price_above", "volume_spike"];

// data.date z TicketClub API je pre-formátovaný string (nie ISO).
// Tvar: "Sat, 19 Dec 2026 · 20:00 (local event time)" alebo "Tue 27 Jul 2027 - 19:00 (local event time)" atď.
function parseEventDate(value: any): string | null {
  if (!value) return null;
  const s = String(value).trim();

  // ISO / "2026-05-23" (voliteľne s časom)
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  // "Sat, 19 Dec 2026 · 20:00" / "Tue 27 Jul 2027 - 19:00" — deň, dátum, mesiac skratka, rok, čas
  const months: Record<string, number> = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };
  const m = s.match(/(\d{1,2})\s+(\w{3})\s+(\d{4})[^\d]*(\d{1,2}):(\d{2})?/i);
  if (m) {
    const mon = months[m[2].toLowerCase()];
    if (mon !== undefined) {
      const d = new Date(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5] ?? 0));
      return isNaN(d.getTime()) ? null : d.toISOString();
    }
  }

  // Len dátum bez času: "19 Dec 2026" / "27 Jul 2027"
  const m2 = s.match(/(\d{1,2})\s+(\w{3})\s+(\d{4})/i);
  if (m2) {
    const mon = months[m2[2].toLowerCase()];
    if (mon !== undefined) {
      const d = new Date(Number(m2[3]), mon, Number(m2[1]));
      return isNaN(d.getTime()) ? null : d.toISOString();
    }
  }

  // "23.05.2026" / "23/05/2026" / "23-05-2026"
  const dmy = s.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
  if (dmy) {
    const d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  // Fallback: V8 Date parse
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });

  const { data, error } = await supabase
    .from("price_alerts")
    .select("*")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ alerts: data ?? [] });
}

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });

  // Pro / Scale / admin gate
  const supabaseService = createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
  const { data: sub } = await supabaseService
    .from("subscriptions").select("plan, status").eq("user_id", user.id).single();
  const { data: profile } = await supabaseService
    .from("profiles").select("role").eq("id", user.id).single();

  const isPro = sub?.plan === "pro" || sub?.plan === "scale" || sub?.status === "trialing";
  const isAdmin = profile?.role === "admin";

  if (!isPro && !isAdmin) {
    return NextResponse.json(
      { error: "Cenové alerty sú dostupné len pre Pro a Scale používateľov.", upgradeRequired: true },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const { event_id, event_title, alert_type } = body ?? {};
  const threshold = Number(body?.threshold);

  if (!event_id || !VALID_TYPES.includes(alert_type) || !Number.isFinite(threshold)) {
    return NextResponse.json({ error: "Neplatné parametre alertu" }, { status: 400 });
  }

  // Baseline: nadiktuje ho aktuálny stav z TicketClub API
  let baseline_value: number | null = null;
  let event_date: string | null = null;
  try {
    const res = await fetch(
      `${BASE}/v1/sales?event=${encodeURIComponent(String(event_id))}&member=alerts-system`,
      {
        headers: {
          "Authorization": `Bearer ${TICKETCLUB_API_KEY}`,
          "x-api-key": TICKETCLUB_API_KEY ?? "",
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(60000),
      }
    );
    const raw = await res.text().catch(() => "");
    if (!res.ok) {
      console.log("[price-alerts] upstream:", res.status, raw.slice(0, 300));
      return NextResponse.json({ error: "Nepodarilo sa načítať baseline z TicketClub API" }, { status: 502 });
    }
    const json = JSON.parse(raw);
    const eventData = json?.data ?? json; // fallback na root ak nie je wrapper
    const avg = Number(eventData?.totals?.avg_price);
    baseline_value = Number.isFinite(avg) ? avg : null;
    event_date = parseEventDate(eventData?.date);
  } catch (e: any) {
    console.log("[price-alerts] baseline fetch error:", e?.name);
    return NextResponse.json({ error: "Nepodarilo sa načítať baseline z TicketClub API" }, { status: 502 });
  }

  const { data: inserted, error } = await supabase
    .from("price_alerts")
    .insert({
      user_id: user.id,
      event_id: String(event_id),
      event_title: event_title ?? null,
      event_date,
      alert_type,
      threshold,
      baseline_value,
      status: "active",
    })
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ alert: inserted }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });

  const id = request.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chýba id alertu" }, { status: 400 });

  const { error } = await supabase
    .from("price_alerts")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
