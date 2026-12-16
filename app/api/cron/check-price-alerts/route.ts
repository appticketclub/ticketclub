import { NextRequest, NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";

const TICKETCLUB_API_KEY = process.env.TICKETCLUB_API_KEY;
const BASE = "https://sales-api.ticketclub.vip";
const APP_URL = "https://app.ticketclub.vip";
const ALERT_FROM = process.env.ALERT_FROM_EMAIL ?? "TicketClub <alerty@ticketclub.vip>";
// Transactional stream v Postmark Serveri (Settings → Message Streams)
const POSTMARK_MESSAGE_STREAM = "outbound";

type AlertRow = {
  id: string;
  user_id: string;
  event_id: string;
  event_title: string | null;
  alert_type: string;
  threshold: number;
  baseline_value: number | null;
};

function fmtNum(n: number, decimals = 2): string {
  return new Intl.NumberFormat("sk-SK", { maximumFractionDigits: decimals }).format(n);
}

// Ľudský popis typu alertu vrátane vypočítanej zmeny
function humanLabel(alert: AlertRow, newValue: number): string {
  const below = alert.baseline_value;
  switch (alert.alert_type) {
    case "price_drop_pct": {
      const pct = below && below > 0 ? ((below - newValue) / below) * 100 : 0;
      return `Priemerná cena klesla o ${fmtNum(pct, 1)} %`;
    }
    case "price_rise_pct": {
      const pct = below && below > 0 ? ((newValue - below) / below) * 100 : 0;
      return `Priemerná cena vzrástla o ${fmtNum(pct, 1)} %`;
    }
    case "price_below":
      return "Priemerná cena klesla pod nastavenú hranicu";
    case "price_above":
      return "Priemerná cena vzrástla nad nastavenú hranicu";
    case "volume_spike":
      return "Nárast objemu predajov";
    default:
      return "Cenový alert";
  }
}

function valueLines(alert: AlertRow, newValue: number): string {
  if (alert.alert_type === "volume_spike") {
    return `Predané za 24 h: <b>${fmtNum(newValue, 0)} ks</b> (hranica ${fmtNum(alert.threshold, 0)} ks)`;
  }
  const old = alert.baseline_value;
  const oldText = old != null ? fmtNum(old) : "—";
  return `Stará cena: <b>${oldText}</b> &nbsp;→&nbsp; Nová cena: <b>${fmtNum(newValue)}</b>`;
}

// Pošle email cez priame Postmark API. Vráti true len ak odoslanie uspelo.
async function sendAlertEmail(userEmail: string, alert: AlertRow, newValue: number): Promise<boolean> {
  const title = alert.event_title ?? `Event ${alert.event_id}`;
  const label = humanLabel(alert, newValue);
  const link = `${APP_URL}/sales-tracker?event=${alert.event_id}`;

  const html = `
    <div style="font-family:Arial,sans-serif;background:#0a0a10;color:#ededed;padding:24px;border-radius:12px">
      <h2 style="color:#a78bfa;margin:0 0 8px">🔔 Cenový alert</h2>
      <p style="font-size:15px;margin:0 0 4px"><b>${title}</b></p>
      <p style="font-size:15px;margin:0 0 12px">${label}</p>
      <p style="font-size:14px;margin:0 0 20px">${valueLines(alert, newValue)}</p>
      <a href="${link}" style="display:inline-block;background:#7b6cf6;color:#fff;text-decoration:none;font-weight:700;padding:10px 18px;border-radius:10px">Otvoriť v Sales Trackeri →</a>
    </div>`;

  try {
    console.log("[check-price-alerts] From value used:", ALERT_FROM, "POSTMARK_SERVER_TOKEN set:", !!process.env.POSTMARK_SERVER_TOKEN, "stream:", POSTMARK_MESSAGE_STREAM);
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
        Subject: `🔔 Cenový alert: ${alert.event_title}`,
        HtmlBody: html,
        MessageStream: POSTMARK_MESSAGE_STREAM,
      }),
    });
    if (!res.ok) {
      console.error("Postmark send failed:", await res.text());
      return false;
    }
    return true;
  } catch (e: any) {
    console.error("Postmark send error:", e?.message);
    return false;
  }
}

export async function GET(request: NextRequest) {
  // Vercel Cron posiela Authorization: Bearer ${CRON_SECRET}
  const auth = request.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const supabaseService = createServiceClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );

  console.log("[check-price-alerts] env check:", {
    SUPABASE_URL: !!process.env.NEXT_PUBLIC_SUPABASE_URL,
    SERVICE_ROLE: !!process.env.SUPABASE_SERVICE_ROLE_KEY,
    TICKETCLUB_API_KEY: !!TICKETCLUB_API_KEY,
    CRON_SECRET: !!process.env.CRON_SECRET,
  });

  // 1) Najprv zmaž expirované alerty (event už prebehol)
  const { data: deleted } = await supabaseService
    .from("price_alerts")
    .delete()
    .eq("status", "active")
    .not("event_date", "is", null)
    .lt("event_date", new Date().toISOString())
    .select("id");
  const expiredCount = deleted?.length ?? 0;

  // 2) Načítaj zvyšné aktívne alerty
  const { data: alerts, error } = await supabaseService
    .from("price_alerts")
    .select("*")
    .eq("status", "active");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const rows = (alerts ?? []) as AlertRow[];
  console.log("[check-price-alerts] Loaded alerts:", rows.length, "expired deleted:", expiredCount);

  // 3) Zoskup podľa event_id (jeden API call na event)
  const byEvent = new Map<string, AlertRow[]>();
  for (const a of rows) {
    if (!byEvent.has(a.event_id)) byEvent.set(a.event_id, []);
    byEvent.get(a.event_id)!.push(a);
  }

  let checked = 0;
  let triggered = 0;

  for (const [eventId, group] of Array.from(byEvent.entries())) {
    let avgPrice = NaN;
    let last24 = 0;
    try {
      const apiUrl = `${BASE}/v1/sales?event=${encodeURIComponent(eventId)}&member=alerts-system`;
      console.log("[check-price-alerts] Fetching event:", eventId, "key present:", !!process.env.TICKETCLUB_API_KEY, "URL:", apiUrl);
      const res = await fetch(apiUrl, {
        headers: {
          "Authorization": `Bearer ${TICKETCLUB_API_KEY}`,
          "x-api-key": TICKETCLUB_API_KEY ?? "",
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(60000),
      });
      const rawText = await res.text();
      console.log(`[check-price-alerts] Raw API response for event ${eventId}:`, rawText.slice(0, 1000));
      if (!res.ok) {
        console.log("[check-price-alerts] TicketClub API error for event", eventId, "status:", res.status, "body:", rawText.slice(0, 300));
        continue; // preskoč tento event, cron pokračuje ďalej
      }
      const json = JSON.parse(rawText);
      const eventData = json?.data ?? json; // fallback na root ak nie je wrapper
      avgPrice = Number(eventData?.totals?.avg_price);
      last24 = Number(eventData?.last_24h?.tickets_sold) || 0;
      if (!Number.isFinite(avgPrice)) {
        console.log("[check-price-alerts] Invalid avgPrice for event", eventId, "raw data.totals:", JSON.stringify(eventData?.totals));
        continue;
      }
    } catch (e: any) {
      console.log("[check-price-alerts] skip event", eventId, "error", e?.name);
      continue;
    }

    for (const alert of group) {
      checked++;
      const baseline = alert.baseline_value;
      const threshold = Number(alert.threshold);
      const newValue = alert.alert_type === "volume_spike" ? last24 : avgPrice;

      let hit = false;
      switch (alert.alert_type) {
        case "price_drop_pct":
          hit = baseline != null && baseline > 0 && ((baseline - avgPrice) / baseline) * 100 >= threshold;
          break;
        case "price_rise_pct":
          hit = baseline != null && baseline > 0 && ((avgPrice - baseline) / baseline) * 100 >= threshold;
          break;
        case "price_below":
          hit = avgPrice <= threshold;
          break;
        case "price_above":
          hit = avgPrice >= threshold;
          break;
        case "volume_spike":
          hit = last24 >= threshold;
          break;
      }

      const nowIso = new Date().toISOString();

      if (hit) {
        // Email userovi cez Postmark
        let emailSent = false;
        const { data: userData } = await supabaseService.auth.admin.getUserById(alert.user_id);
        const email = userData?.user?.email;
        if (email) {
          emailSent = await sendAlertEmail(email, alert, newValue);
        }

        if (emailSent) {
          await supabaseService
            .from("price_alerts")
            .update({ status: "triggered", triggered_at: nowIso, last_checked_at: nowIso, last_value: newValue })
            .eq("id", alert.id);
          triggered++;
        } else {
          // Email sa neposlal — nenechaj alert "spustený", skús nabudúce
          await supabaseService
            .from("price_alerts")
            .update({ last_checked_at: nowIso, last_value: newValue })
            .eq("id", alert.id);
        }
      } else {
        await supabaseService
          .from("price_alerts")
          .update({ last_checked_at: nowIso, last_value: newValue })
          .eq("id", alert.id);
      }
    }
  }

  return NextResponse.json({ expired: expiredCount, checked, triggered });
}
