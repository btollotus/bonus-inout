// app/api/trigger-quote-pdf/route.ts
import { NextRequest, NextResponse } from "next/server";
import { requireLogin } from "@/lib/auth/require-login";
import { createClient } from "@supabase/supabase-js";

export async function POST(req: NextRequest) {
  // ✅ 로그인한 사용자만 허용 (GitHub Actions 실행)
  const auth = await requireLogin();
  if (!auth.ok) return NextResponse.json({ error: auth.error }, { status: auth.status });
  try {
    const body = await req.json();
    const { quoteRequestId, fileName } = body;
    // 거래명세서 여부 + 거래일 (형식이 맞을 때만 인정, 그 외는 기존 견적서 그대로)
    const isStatement = body.docType === "statement";
    const tradeDate = typeof body.tradeDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(body.tradeDate) ? body.tradeDate : "";

    if (!quoteRequestId || !fileName) {
      return NextResponse.json({ error: "quoteRequestId, fileName 필수" }, { status: 400 });
    }

    const owner = process.env.GITHUB_REPO_OWNER;
    const repo  = process.env.GITHUB_REPO_NAME;
    const pat   = process.env.GITHUB_PAT;

    if (!owner || !repo || !pat) {
      return NextResponse.json({ error: "GitHub 환경변수 누락" }, { status: 500 });
    }

    // 화면 HTML 스냅샷 저장 (html이 있을 때만 — 없으면 기존 동작 그대로)
    let snapshotId = "";
    if (typeof body.html === "string" && body.html.length > 0) {
      const supabaseAdmin = createClient(
        process.env.NEXT_PUBLIC_SUPABASE_URL!,
        process.env.SUPABASE_SERVICE_ROLE_KEY!
      );
      const { data: snap, error: snapError } = await supabaseAdmin
        .from("quote_pdf_snapshots")
        .insert({ quote_request_id: String(quoteRequestId), file_name: fileName, html: body.html })
        .select("id")
        .single();
      if (snapError || !snap) {
        console.error("trigger-quote-pdf snapshot insert error:", snapError);
        return NextResponse.json({ error: "스냅샷 저장 실패", detail: snapError?.message ?? "no row" }, { status: 500 });
      }
      snapshotId = String(snap.id);
    }

    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/actions/workflows/quote-pdf-to-drive.yml/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${pat}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          ref: "main",
          inputs: {
            quote_request_id: String(quoteRequestId),
            file_name: fileName,
            ...(isStatement ? { doc_type: "statement", trade_date: tradeDate } : {}),
            ...(snapshotId ? { snapshot_id: snapshotId } : {}),
          },
        }),
      }
    );

    if (!response.ok) {
      const errorText = await response.text();
      return NextResponse.json({ error: "GitHub Actions 트리거 실패", detail: errorText }, { status: 500 });
    }

    return NextResponse.json({
      success: true,
      message: "견적서 PDF 생성이 시작되었습니다. (약 1~2분 소요)",
    });
  } catch (err) {
    console.error("trigger-quote-pdf error:", err);
    return NextResponse.json({ error: "서버 오류" }, { status: 500 });
  }
}
