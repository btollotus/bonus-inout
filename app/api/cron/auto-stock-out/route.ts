import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

export async function GET(request: NextRequest) {
  const authHeader = request.headers.get("authorization");
  if (!process.env.CRON_SECRET || authHeader !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    // 오늘 날짜 KST 기준
    const todayKST = new Date(
      new Date().toLocaleString("sv-SE", { timeZone: "Asia/Seoul" })
    );
    const todayStr = `${todayKST.getFullYear()}-${String(todayKST.getMonth() + 1).padStart(2, "0")}-${String(todayKST.getDate()).padStart(2, "0")}`;

    console.log(`[auto-stock-out] 실행일 KST: ${todayStr}`);

    // 0. 최근 14일 출고분 중 출고(OUT) 기록이 빠진 건 보완 — 완료 후 출고일 변경, 출고일 지난 뒤 포장완료, Cron 실패 대비
    //    실패해도 아래 오늘 출고 처리는 그대로 진행
    try {
      const { data: missedRows, error: missedErr } = await supabase.rpc("rpc_backfill_missing_stock_out", { p_days: 14 });
      if (missedErr) console.error("[auto-stock-out] 누락 출고 보완 실패:", missedErr.message);
      for (const r of (missedRows ?? []) as any[]) {
        const line = `[auto-stock-out] 누락 출고 보완 (${r.r_status}): ${r.r_work_order_no} - ${r.r_item_name} / 수량 ${r.r_qty} / 재고 ${r.r_balance} / 출고일 ${r.r_out_date}`;
        if (r.r_status === "출고추가") console.log(line); else console.error(line);
      }
    } catch (missedEx: any) {
      console.error("[auto-stock-out] 누락 출고 보완 예외:", missedEx?.message ?? missedEx);
    }

    // 1. 오늘 출고일인 주문 조회
    const { data: orders, error: ordersErr } = await supabase
      .from("orders")
      .select("id, ship_date")
      .eq("ship_date", todayStr);

    if (ordersErr) throw new Error("orders 조회 실패: " + ordersErr.message);
    if (!orders || orders.length === 0) {
      console.log("[auto-stock-out] 오늘 출고 주문 없음");
      return NextResponse.json({ processed: 0, skipped: 0, errors: [] });
    }

    console.log(`[auto-stock-out] 대상 주문 ${orders.length}건`);

    let processed = 0;
    let skipped = 0;
    const errors: string[] = [];

    for (const order of orders) {
      // 2. 연결된 work_orders 조회
      const { data: woRows, error: woErr } = await supabase
        .from("work_orders")
        .select("id, work_order_no")
        .eq("linked_order_id", order.id);

      if (woErr) { errors.push(`WO 조회 실패 (order ${order.id}): ${woErr.message}`); continue; }
      if (!woRows || woRows.length === 0) { skipped++; continue; }

      for (const wo of woRows) {
        // 3. work_order_items 조회 (actual_qty > 0, expiry_date 있는 것만)
        const { data: items, error: itemsErr } = await supabase
          .from("work_order_items")
          .select("id, actual_qty, order_qty, expiry_date, barcode_no, sub_items")
          .eq("work_order_id", wo.id)
          .gt("actual_qty", 0)
          .not("expiry_date", "is", null);

        if (itemsErr) { errors.push(`items 조회 실패 (wo ${wo.work_order_no}): ${itemsErr.message}`); continue; }
        if (!items || items.length === 0) { skipped++; continue; }

        // 3-1. 같은 lot(variant+소비기한)·같은 품목명 줄은 actual_qty 합산 — OUT 메모가 같아 첫 줄만 출고되던 문제 방지
        const barcodeList = Array.from(new Set(items.map((i: any) => i.barcode_no).filter(Boolean)));
        const barcodeVariantMap = new Map<string, string>();
        if (barcodeList.length > 0) {
          const { data: pbRows } = await supabase
            .from("product_barcodes")
            .select("barcode, variant_id")
            .in("barcode", barcodeList);
          for (const r of pbRows ?? []) { if (r.variant_id) barcodeVariantMap.set(r.barcode, r.variant_id); }
        }
        const { data: woVariantRow } = await supabase.from("work_orders").select("variant_id").eq("id", wo.id).single();
        const woVariantId: string | null = woVariantRow?.variant_id ?? null;
        const groupMap = new Map<string, any>();
        for (const it of items) {
          const nm: string = (it.sub_items ?? [])[0]?.name ?? "";
          const vId = (it.barcode_no ? barcodeVariantMap.get(it.barcode_no) : undefined) ?? woVariantId ?? "";
          const key = `${vId}|${it.expiry_date}|${nm}`;
          const g = groupMap.get(key);
          if (g) { g.actual_qty += it.actual_qty; } else { groupMap.set(key, { ...it }); }
        }
        const groupedItems = Array.from(groupMap.values());

        for (const item of groupedItems) {
          // 성형틀, 인쇄제판 제외
          const itemName: string = (item.sub_items ?? [])[0]?.name ?? "";
          if (itemName.startsWith("성형틀") || itemName.startsWith("인쇄제판")) { skipped++; continue; }

          // 4. variant_id 조회 (barcode_no → product_barcodes)
          let variantId: string | null = null;
          if (item.barcode_no) {
            const { data: pbData } = await supabase
              .from("product_barcodes")
              .select("variant_id")
              .eq("barcode", item.barcode_no)
              .maybeSingle();
            variantId = pbData?.variant_id ?? null;
          }
          if (!variantId) {
            // work_orders.variant_id fallback
            const { data: woData } = await supabase
              .from("work_orders")
              .select("variant_id")
              .eq("id", wo.id)
              .single();
            variantId = woData?.variant_id ?? null;
          }
          if (!variantId) { errors.push(`variant 없음: ${wo.work_order_no} - ${itemName}`); continue; }

          // 5. lot 조회 (variant_id + expiry_date)
          const { data: lot } = await supabase
            .from("lots")
            .select("id")
            .eq("variant_id", variantId)
            .eq("expiry_date", item.expiry_date)
            .maybeSingle();

          if (!lot) { errors.push(`lot 없음: ${wo.work_order_no} - ${itemName}`); continue; }

          // 6. IN 있는지 확인
          const { data: inMov } = await supabase
            .from("movements")
            .select("id")
            .eq("lot_id", lot.id)
            .eq("type", "IN")
            .limit(1);

          if (!inMov || inMov.length === 0) { skipped++; continue; }

          // 7. OUT 이미 있는지 확인 (멱등성)
          const outNote = `거래내역 OUT - ${wo.work_order_no} - ${itemName}`;
          const { data: existingOut } = await supabase
            .from("movements")
            .select("id")
            .eq("lot_id", lot.id)
            .eq("type", "OUT")
            .eq("note", outNote)
            .limit(1);

          if (existingOut && existingOut.length > 0) {
            console.log(`[auto-stock-out] 이미 처리됨: ${outNote}`);
            skipped++;
            continue;
          }

          // 8. 임시출고(재고부족) 기록 삭제 — 정식 OUT으로 교체하기 전에 정리
          //    linked_order_id = order.id 인 임시 lot movements 조회 후 삭제
          const tempNotePrefix = `재고부족 임시출고 - ${order.id} - ${itemName}`;
          const { data: tempMovs } = await supabase
            .from("movements")
            .select("id, lot_id")
            .eq("note", tempNotePrefix)
            .limit(1);
          if (tempMovs && tempMovs.length > 0) {
            const tempMov = tempMovs[0];
            await supabase.from("movements").delete().eq("id", tempMov.id);
            // 임시 lot도 삭제 (movements가 없어지면 고아 lot이 되므로)
            await supabase.from("lots").delete().eq("id", tempMov.lot_id).eq("is_temp", true);
            console.log(`[auto-stock-out] 임시출고 정리 완료: ${tempNotePrefix}`);
          }

          // 9. OUT insert (qty = actual_qty 기준 — 추가생산 포함 전체 출고, happened_at = ship_date KST)
          const { error: outErr } = await supabase.from("movements").insert({
            lot_id: lot.id,
            type: "OUT",
            qty: item.actual_qty,
            happened_at: `${order.ship_date}T00:00:00+09:00`,
            note: outNote,
          });

          if (outErr) {
            errors.push(`OUT insert 실패 (${outNote}): ${outErr.message}`);
          } else {
            console.log(`[auto-stock-out] OUT 처리 완료: ${outNote}`);
            processed++;
          }
        }
      }
    }

    console.log(`[auto-stock-out] 완료 — processed: ${processed}, skipped: ${skipped}, errors: ${errors.length}`);
    return NextResponse.json({ processed, skipped, errors });

  } catch (e: any) {
    console.error("[auto-stock-out] 예외:", e);
    return NextResponse.json({ error: e.message }, { status: 500 });
  }
}