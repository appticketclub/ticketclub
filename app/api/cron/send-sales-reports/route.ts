import { NextRequest, NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";

const TICKETCLUB_API_KEY = process.env.TICKETCLUB_API_KEY;
const BASE = "https://sales-api.ticketclub.vip";
const APP_URL = "https://app.ticketclub.vip";
const ALERT_FROM = process.env.ALERT_FROM_EMAIL ?? "TicketClub <alerty@ticketclub.vip>";
const POSTMARK_MESSAGE_STREAM = "outbound";
const VALID_SLOTS = ["09:00", "15:00", "21:00"];

interface SubRow {
  id: string;
  user_id: string;
  event_id: string;
  event_title: string | null;
  event_date: string | null;
  send_times: string[];
  status: string;
}

function fmt(v: any, dec = 0): string {
  if (v == null) return "—";
  return Number(v).toLocaleString("cs-CZ", { minimumFractionDigits: dec, maximumFractionDigits: dec });
}

function getCurrentSlot(): string {
  const now = new Date();
  const fmtBrat = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Bratislava",
    hour: "2-digit",
    hour12: false,
  });
  const hour = fmtBrat.format(now);
  return `${hour}:00`;
}

function buildEventHtml(eventData: any, eventId: string): string {
  const totals = eventData?.totals ?? {};
  const last24h = eventData?.last_24h ?? {};
  const lastSales: any[] = eventData?.last_sales ?? [];
  const charts = eventData?.charts ?? {};
  const currency = eventData?.currency ?? "EUR";
  const aiSummary = eventData?.ai_summary;
  const title = eventData?.title ?? "Neznámy event";
  const venue = eventData?.venue;
  const date = eventData?.date;

  const prices = lastSales.map((s: any) => Number(s.price)).filter((n: number) => !isNaN(n) && n > 0);
  const lowest = prices.length ? Math.min(...prices) : null;
  const highest = prices.length ? Math.max(...prices) : null;
  const totalVol = lastSales
    .filter((s: any) => (Number(s.price) || 0) > 0)
    .reduce((acc: number, s: any) => acc + (Number(s.price) || 0) * (Number(s.tickets) || 0), 0);

  const stats = [
    { label: "Celkový počet predajov", value: fmt(totals.sales) },
    { label: "Predaných lístkov", value: fmt(totals.tickets_sold) },
    { label: "Predané za 24h", value: fmt(last24h.tickets_sold) },
    { label: "Dostupných lístkov", value: fmt(totals.available_tickets) },
    { label: "Priemerná cena", value: totals.avg_price != null ? `${fmt(totals.avg_price, 2)} ${currency}` : "—" },
    { label: "Najnižšia cena", value: lowest != null ? `${fmt(lowest, 2)} ${currency}` : "—" },
    { label: "Najvyššia cena", value: highest != null ? `${fmt(highest, 2)} ${currency}` : "—" },
    { label: "Celkový objem", value: totalVol > 0 ? `${fmt(totalVol, 2)} ${currency}` : "—" },
  ];

  // Stĺpcový graf z daily_sales
  const dailySales: any[] = charts.daily_sales ?? [];
  const maxSales = Math.max(1, ...dailySales.map((d: any) => Number(d.daily_sales ?? d.tickets ?? d.sales ?? 0)));
  const chartBars = dailySales.slice(-20).map((d: any) => {
    const val = Number(d.daily_sales ?? d.tickets ?? d.sales ?? 0);
    const h = Math.round((val / maxSales) * 100);
    const day = String(d.day ?? d.date ?? "").slice(5);
    return `<td style="vertical-align:bottom;text-align:center;padding:2px">
      <div style="width:22px;height:${Math.max(h, 2)}px;background:#7b6cf6;margin:0 auto;border-radius:2px 2px 0 0"></div>
      <div style="font-size:8px;color:#888;margin-top:2px">${day}</div>
    </td>`;
  }).join("");

  // Tabuľka posledných predajov (top 25)
  const salesRows = [...lastSales]
    .sort((a: any, b: any) => {
      const ta = new Date(String(a.date ?? "")).getTime() || 0;
      const tb = new Date(String(b.date ?? "")).getTime() || 0;
      return tb - ta;
    })
    .slice(0, 25)
    .map((s: any) => `<tr>
      <td style="padding:4px 8px;border-bottom:1px solid #eee;font-size:11px">${s.block ?? "—"}</td>
      <td style="padding:4px 8px;border-bottom:1px solid #eee;font-size:11px">${s.tickets ?? "—"}</td>
      <td style="padding:4px 8px;border-bottom:1px solid #eee;font-size:11px;color:#4ade80;font-weight:700">${s.price != null ? `${fmt(s.price, 2)} ${currency}` : "—"}</td>
      <td style="padding:4px 8px;border-bottom:1px solid #eee;font-size:11px;color:#888">${s.date ?? "—"}</td>
    </tr>`).join("");

  return `
    <div style="margin-bottom:2rem;padding-bottom:1.5rem;border-bottom:2px solid #1a1a1a">
      <h2 style="font-size:18px;margin:0 0 4px">${title}</h2>
      ${venue ? `<div style="font-size:13px;color:#666;margin-bottom:2px">${venue}</div>` : ""}
      ${date ? `<div style="font-size:13px;color:#666;margin-bottom:12px">${date}</div>` : ""}
      ${aiSummary ? `<div style="background:#f5f5f5;border-radius:8px;padding:10px 14px;margin-bottom:12px;font-size:13px;color:#333;line-height:1.5">${aiSummary}</div>` : ""}
      <table style="width:100%;border-collapse:collapse;margin-bottom:12px">
        <tr>${stats.map(s => `<td style="width:25%;padding:8px;border:1px solid #eee;font-size:11px">
          <div style="color:#888;margin-bottom:2px">${s.label}</div>
          <div style="font-weight:700;font-size:14px">${s.value}</div>
        </td>`).join("")}</tr>
      </table>
      ${chartBars ? `<table style="width:100%;border-collapse:collapse;margin-bottom:12px"><tr>${chartBars}</tr></table>` : ""}
      ${salesRows ? `<table style="width:100%;border-collapse:collapse">
        <thead><tr>
          <th style="padding:4px 8px;text-align:left;font-size:11px;color:#888;border-bottom:2px solid #eee">Blok</th>
          <th style="padding:4px 8px;text-align:left;font-size:11px;color:#888;border-bottom:2px solid #eee">Počet</th>
          <th style="padding:4px 8px;text-align:left;font-size:11px;color:#888;border-bottom:2px solid #eee">Cena</th>
          <th style="padding:4px 8px;text-align:left;font-size:11px;color:#888;border-bottom:2px solid #eee">Dátum</th>
        </tr></thead>
        <tbody>${salesRows}</tbody>
      </table>` : ""}
      <a href="${APP_URL}/sales-tracker?event=${encodeURIComponent(eventId)}" style="display:inline-block;margin-top:12px;background:#7b6cf6;color:#fff;text-decoration:none;font-weight:700;padding:8px 16px;border-radius:8px;font-size:13px">Zobraziť v appke →</a>
    </div>
  `;
}

async function sendReportEmail(userEmail: string, eventHtmls: string[]): Promise<boolean> {
  const html = `<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;background:#fff;max-width:600px;margin:0 auto;padding:20px">
    <h1 style="font-size:22px;color:#111;margin-bottom:16px">📊 Sales Tracker Report</h1>
    ${eventHtmls.join('<hr style="border:none;border-top:1px solid #eee;margin:16px 0">')}
    <p style="font-size:11px;color:#888;margin-top:20px">Tento email bol zaslaný automaticky z TicketClub Sales Trackeru.</p>
  </body></html>`;

  try {
    console.log("[send-sales-reports] Sending email to:", userEmail, "From:", ALERT_FROM, "events:", eventHtmls.length);
    const res = await fetch("https://api.postmarkapp.com/email", {
      method: "POST",
      headers: {
        "Accept": "application/json",
        "Content-Type": "application/json",
        "X-Postmark-Server-Token": process.env.POSTMARK_SERVER_TOKEN!,
      },
      body: JSON.stringify({
        From: ALERT_FROM,
        To: userEmail,
        Subject: `📊 Sales Tracker Report (${eventHtmls.length} ${eventHtmls.length === 1 ? "event" : "eventov"})`,
        HtmlBody: html,
        MessageStream: POSTMARK_MESSAGE_STREAM,
      }),
    });
    if (!res.ok) {
      console.log("[send-sales-reports] Postmark error:", res.status, (await res.text().catch(() => "")).slice(0, 200));
      return false;
    }
    return true;
  } catch (e: any) {
    console.log("[send-sales-reports] email send error:", e?.name);
    return false;
  }
}

export async function GET(request: NextRequest) {
  const auth = request.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabaseService = createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  console.log("[send-sales-reports] env check:", {
    SUPABASE_URL: !!process.env.NEXT_PUBLIC_SUPABASE_URL,
    SERVICE_ROLE: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
    TICKETCLUB_API_KEY: !!TICKETCLUB_API_KEY,
    POSTMARK_SERVER_TOKEN: !!process.env.POSTMARK_SERVER_TOKEN,
    CRON_SECRET: !!process.env.CRON_SECRET,
  });

  // 1) Zmaž expirované subscriptions
  const { data: deleted } = await supabaseService
    .from("sales_tracker_subscriptions")
    .delete()
    .eq("status", "active")
    .not("event_date", "is", null)
    .lt("event_date", new Date().toISOString())
    .select("id");
  const expiredCount = deleted?.length ?? 0;

  // 2) Zisti aktuálny časový slot (Europe/Bratislava, HH:00)
  const currentSlot = getCurrentSlot();
  console.log("[send-sales-reports] current slot:", currentSlot);

  if (!VALID_SLOTS.includes(currentSlot)) {
    console.log("[send-sales-reports] slot not in 09:00/15:00/21:00, skipping");
    return NextResponse.json({ expired: expiredCount, usersNotified: 0, eventsChecked: 0, slot: currentSlot });
  }

  // 3) Načítaj subscriptions pre aktuálny slot
  const { data: subs, error } = await supabaseService
    .from("sales_tracker_subscriptions")
    .select("*")
    .eq("status", "active")
    .contains("send_times", [currentSlot]);

  console.log("[send-sales-reports] Loaded subscriptions:", (subs ?? []).length, "error:", error?.message ?? "none");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = (subs ?? []) as SubRow[];
  if (rows.length === 0) {
    return NextResponse.json({ expired: expiredCount, usersNotified: 0, eventsChecked: 0, slot: currentSlot });
  }

  // 4) Zoskup podľa event_id (jeden API call na event)
  const byEvent = new Map<string, SubRow[]>();
  for (const r of rows) {
    const arr = byEvent.get(r.event_id) ?? [];
    arr.push(r);
    byEvent.set(r.event_id, arr);
  }

  // 5) Pre každý event zavolaj TicketClub API
  const eventDataCache = new Map<string, any>();
  let eventsChecked = 0;

  for (const [eventId, group] of Array.from(byEvent.entries())) {
    try {
      const apiUrl = `${BASE}/v1/sales?event=${encodeURIComponent(eventId)}&member=reports-system`;
      console.log("[send-sales-reports] Fetching event:", eventId, "URL:", apiUrl);
      const res = await fetch(apiUrl, {
        headers: {
          "Authorization": `Bearer ${TICKETCLUB_API_KEY}`,
          "x-api-key": TICKETCLUB_API_KEY ?? "",
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(60000),
      });
      const rawText = await res.text();
      console.log(`[send-sales-reports] Raw API response for event ${eventId}:`, rawText.slice(0, 500));
      if (!res.ok) {
        console.log("[send-sales-reports] skip event", eventId, "status:", res.status);
        continue;
      }
      const json = JSON.parse(rawText);
      const eventData = json?.data ?? json;
      eventDataCache.set(eventId, eventData);
      eventsChecked++;
    } catch (e: any) {
      console.log("[send-sales-reports] skip event", eventId, "error", e?.name);
      continue;
    }
  }

  // 6) Zoskup podľa user_id (digest — jeden email na usera so všetkými eventmi)
  const byUser = new Map<string, SubRow[]>();
  for (const r of rows) {
    if (!eventDataCache.has(r.event_id)) continue;
    const arr = byUser.get(r.user_id) ?? [];
    arr.push(r);
    byUser.set(r.user_id, arr);
  }

  // 7) Pre každého usera zostav a pošli email
  let usersNotified = 0;
  for (const [userId, userSubs] of Array.from(byUser.entries())) {
    // Získaj email usera
    const { data: userData } = await supabaseService.auth.admin.getUserById(userId);
    const userEmail = userData?.user?.email;
    if (!userEmail) {
      console.log("[send-sales-reports] no email for user", userId);
      continue;
    }

    // Zostav HTML pre každý event
    const eventHtmls: string[] = [];
    for (const s of userSubs) {
      const eventData = eventDataCache.get(s.event_id);
      if (!eventData) continue;
      eventHtmls.push(buildEventHtml(eventData, s.event_id));
    }

    if (eventHtmls.length === 0) continue;

    const sent = await sendReportEmail(userEmail, eventHtmls);
    if (sent) {
      usersNotified++;
      // Aktualizuj last_sent_at pre všetky subscriptions tohto usera v tomto slote
      const subIds = userSubs.map(s => s.id);
      await supabaseService
        .from("sales_tracker_subscriptions")
        .update({ last_sent_at: new Date().toISOString() })
        .in("id", subIds);
    }
  }

  return NextResponse.json({
    expired: expiredCount,
    usersNotified,
    eventsChecked,
    slot: currentSlot,
  });
}
