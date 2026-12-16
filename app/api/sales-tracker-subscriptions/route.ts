import { NextRequest, NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";

const TICKETCLUB_API_KEY = process.env.TICKETCLUB_API_KEY;
const BASE = "https://sales-api.ticketclub.vip";
const VALID_TIMES = ["09:00", "15:00", "21:00"];

// Parser zdieľaný s price-alerts (rovnaká logika)
function parseEventDate(value: any): string | null {
  if (!value) return null;
  const s = String(value).trim();

  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (iso) {
    const d = new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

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

  const m2 = s.match(/(\d{1,2})\s+(\w{3})\s+(\d{4})/i);
  if (m2) {
    const mon = months[m2[2].toLowerCase()];
    if (mon !== undefined) {
      const d = new Date(Number(m2[3]), mon, Number(m2[1]));
      return isNaN(d.getTime()) ? null : d.toISOString();
    }
  }

  const dmy = s.match(/(\d{1,2})[./-](\d{1,2})[./-](\d{4})/);
  if (dmy) {
    const d = new Date(Number(dmy[3]), Number(dmy[2]) - 1, Number(dmy[1]));
    return isNaN(d.getTime()) ? null : d.toISOString();
  }

  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });

  const { data, error } = await supabase
    .from("sales_tracker_subscriptions")
    .select("*")
    .eq("user_id", user.id)
    .order("created_at", { ascending: false });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ subscriptions: data ?? [] });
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
      { error: "Pravidelné reporty sú dostupné len pre Pro a Scale používateľov.", upgradeRequired: true },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => ({}));
  const { event_id, event_title } = body ?? {};
  const send_times: string[] = (body?.send_times ?? []).filter((t: string) => VALID_TIMES.includes(t));

  if (!event_id || send_times.length === 0) {
    return NextResponse.json({ error: "Neplatné parametre" }, { status: 400 });
  }

  // Získaj event_date z TicketClub API
  let event_date: string | null = null;
  try {
    const res = await fetch(
      `${BASE}/v1/sales?event=${encodeURIComponent(String(event_id))}&member=reports-system`,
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
    if (res.ok) {
      const json = JSON.parse(raw);
      const eventData = json?.data ?? json;
      event_date = parseEventDate(eventData?.date);
    }
  } catch {
    // ak API zlyhá, pokračuj s null — subscription bude fungovať, len bez auto-expirácie
  }

  // Upsert: ak už existuje (user_id + event_id), aktualizuj send_times
  const { data: existing } = await supabase
    .from("sales_tracker_subscriptions")
    .select("id")
    .eq("user_id", user.id)
    .eq("event_id", String(event_id))
    .single();

  if (existing) {
    const { data: updated, error } = await supabase
      .from("sales_tracker_subscriptions")
      .update({ send_times, event_title: event_title ?? null, event_date })
      .eq("id", existing.id)
      .select()
      .single();
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({ subscription: updated });
  }

  const { data: inserted, error } = await supabase
    .from("sales_tracker_subscriptions")
    .insert({
      user_id: user.id,
      event_id: String(event_id),
      event_title: event_title ?? null,
      event_date,
      send_times,
      status: "active",
    })
    .select()
    .single();

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ subscription: inserted }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Prihláste sa" }, { status: 401 });

  const id = new URL(request.url).searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Chýba id" }, { status: 400 });

  const { error } = await supabase
    .from("sales_tracker_subscriptions")
    .delete()
    .eq("id", id)
    .eq("user_id", user.id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
