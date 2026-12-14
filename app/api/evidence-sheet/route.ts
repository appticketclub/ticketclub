import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";

export async function GET() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { data } = await supabase
    .from("evidence_sheets")
    .select("sheet_url, sheet_id")
    .eq("user_id", user.id)
    .maybeSingle();

  return NextResponse.json({
    sheet_url: data?.sheet_url ?? null,
    sheet_id: data?.sheet_id ?? null,
  });
}

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { url } = await request.json();
  const match = String(url ?? "").match(/docs\.google\.com\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (!match) {
    return NextResponse.json({ error: "Neplatný odkaz na Google Sheets" }, { status: 400 });
  }

  const sheet_id = match[1];
  const { error } = await supabase
    .from("evidence_sheets")
    .upsert(
      { user_id: user.id, sheet_url: url, sheet_id, updated_at: new Date().toISOString() },
      { onConflict: "user_id" }
    );

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  return NextResponse.json({ ok: true, sheet_id });
}

export async function DELETE() {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  await supabase.from("evidence_sheets").delete().eq("user_id", user.id);

  return NextResponse.json({ ok: true });
}
