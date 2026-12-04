"use client";

import React, { useRef } from "react";

// ─────────────────────── Types ───────────────────────
type PrintItem = {
  productType: string;
  nickname?: string | null;
  colorType: "dark" | "white";
  isRaise: boolean;
  widthMm: number | null;
  heightMm: number | null;
  thickness: string;
  quantity: number;
  isNew: boolean;
  designChanged: boolean;
  useStockMold: boolean;
  moldCost: number;
  plateCost: number;
  sheetCost: number;
  workFee: number;
  V: number;
  manualV: number;
};

type QuotePrintProps = {
  onClose: () => void;
  quoteData: {
    customerName: string;
    quoteDate: string;
    inputMode: "auto" | "manual";
    items: PrintItem[];
    memo: string | null;
    iceboxPrice: number;
    iceboxQty?: number;
    deliveryPrice: number;
    deliveryQty?: number;
    iceboxItems?: { label: string; price: number; qty: number }[];
    deliveryItems?: { label: string; price: number; qty: number }[];
    quoteRequestId?: string | null;
  };
};

// ─────────────────────── 회사 정보 ───────────────────────
const OUR = {
  name: "주식회사 보누스메이트",
  nameShort: "(주)보누스메이트",
  business_no: "343-88-03009",
  ceo: "조대성",
  address: "경기도 파주시 광탄면 장지산로 250-90. 1동",
  bizType: "제조업",
  bizItem: "식품제조가공업",
  phone: "02-356-3380",
  kakao: "cacaoplus",
  email: "bonusmate@naver.com",
  bank: "국민은행 024801-04-536001(주식회사 보누스메이트)",
  website: "www.bonusmate.co.kr",
};

// ─────────────────────── Helpers ───────────────────────
const fmt = (n: number) => Number(n ?? 0).toLocaleString("ko-KR");

function numberToKorean(n: number): string {
  if (n === 0) return "영";
  const units = ["", "일", "이", "삼", "사", "오", "육", "칠", "팔", "구"];
  const tens  = ["", "십", "백", "천"];
  const bigs  = ["", "만", "억", "조"];
  let result = "";
  let bigIdx = 0;
  while (n > 0) {
    const chunk = n % 10000;
    if (chunk !== 0) {
      let chunkStr = "";
      let tmp = chunk, tenIdx = 0;
      while (tmp > 0) {
        const d = tmp % 10;
        if (d !== 0) chunkStr = units[d] + tens[tenIdx] + chunkStr;
        tmp = Math.floor(tmp / 10); tenIdx++;
      }
      result = chunkStr + bigs[bigIdx] + result;
    }
    n = Math.floor(n / 10000); bigIdx++;
  }
  return result;
}

function formatDateKorean(ymd: string): string {
  if (!ymd) return "";
  const [y, m, d] = ymd.split("-");
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  const dow = days[new Date(ymd).getDay()];
  return `${y}년 ${parseInt(m)}월 ${parseInt(d)}일 ${dow}요일`;
}

// 오늘 날짜 (KST, YYYY-MM-DD) — 거래명세서 거래일 기본값
const todayKST = () => {
  const d = new Date(new Date().toLocaleString("sv-SE", { timeZone: "Asia/Seoul" }));
  return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
};

// ─────────────────────── Component ───────────────────────
export default function QuotePrintModal({ onClose, quoteData }: QuotePrintProps) {
  const printRef = useRef<HTMLDivElement>(null);
  const [saving, setSaving] = React.useState(false);
  const [saveMsg, setSaveMsg] = React.useState<string | null>(null);
  const [sharing, setSharing] = React.useState(false);
  const sharingRef = useRef(false);
  const shareFileRef = useRef<File | null>(null);
  // ── 문서 종류 (기본값 견적서) / 거래명세서 거래일 ──
  const [docType, setDocType] = React.useState<"quote" | "statement">("quote");
  const [tradeDate, setTradeDate] = React.useState<string>(todayKST());

  const { customerName, quoteDate, inputMode, items, memo, iceboxPrice, iceboxQty, deliveryPrice, deliveryQty, iceboxItems, deliveryItems, quoteRequestId } = quoteData;
  const isStatement = docType === "statement";
  const docDate = isStatement ? tradeDate : quoteDate;      // 견적서: 기존 quoteDate 그대로
  const docLabel = isStatement ? "거래명세서" : "견적서";

  // ── 식품유형 (첫 품목 기준) ──
  const firstItem = items[0];
  // 색상 인쇄 품목만 대상 — 운임/기성품/전사지 등 비색상 부가품목(color_type=null → "dark" 기본값 오염)은 식품유형 계산에서 제외
  const colorPrintPrefixes = ["전사", "레이즈", "도눔", "롤리팝", "입체초콜릿"];
  const colorPrintItems = items.filter(item =>
    item.productType !== "전사지" &&
    (item.isRaise || colorPrintPrefixes.some(k => item.productType.includes(k)))
  );
  const foodTypes = [...new Map(
    colorPrintItems.map(item => [
      item.colorType === "dark" && !item.isRaise ? "준초콜릿" : "당류가공품",
      item.isRaise ? "컬러인쇄" : item.colorType === "dark" ? "다크" : "화이트",
    ])
  ).entries()].map(([food, color]) => `${color}(${food})`);
  // ── 주의사항 (첫 품목 기준) ──
  const cautions: string[] = [];
  if (firstItem?.productType !== "전사지") {
    if (firstItem?.isRaise) {
      cautions.push("본 제품은 인쇄면에 물이 묻으면 번지거나 지워질 수 있으니 주의하셔야되고, 특히 냉동,냉장 보관시 결로에 의해 번질 수 있으니 주의하셔야됩니다.");
    }
    cautions.push("27도 이하 건조한 곳에 보관하세요.");
  }

  // ── 품목 행 구성 ──
  type LineItem = { name: string; qty: string; unit: number; supply: number; vat: number; total: number };
  const lineItems: LineItem[] = [];

  for (const item of items) {
      // ── 전사지 단독 품목 처리 ──
      if (item.productType === "전사지") {
                // 수동 단가 반영: 계산/저장된 전사지 비용(sheetCost) 기준, 값이 없으면 기존 장당 3,000원
                const sheetSupply = item.sheetCost > 0 ? item.sheetCost : item.quantity * 3000;
                const sheetUnit = item.quantity > 0 ? Math.round(sheetSupply / item.quantity) : 3000;
                const sheetName = (item.nickname ? `[${item.nickname}] ` : "") + `전사지 (${item.quantity}장 × ${fmt(sheetUnit)}원)`;
                lineItems.push({
                  name: sheetName,
                  qty: String(item.quantity),
                  unit: sheetUnit,
          supply: sheetSupply,
          vat: Math.round(sheetSupply * 0.1),
          total: sheetSupply + Math.round(sheetSupply * 0.1),
        });
        if (item.plateCost > 0) {
          lineItems.push({
            name: "인쇄제판 (최초 1회)",
            qty: "1",
            unit: item.plateCost,
            supply: item.plateCost,
            vat: Math.round(item.plateCost * 0.1),
            total: item.plateCost + Math.round(item.plateCost * 0.1),
          });
        }
        continue;
      }

    const isDoneum = item.productType.includes("도눔");
    const knownPrefixes = ["전사", "레이즈", "도눔", "롤리팝", "입체초콜릿"];
    const isPresetItem = !item.isRaise && !knownPrefixes.some(k => item.productType.includes(k));
    const colorLabel = isPresetItem
      ? item.productType
      : (isDoneum ? "도눔 " : "") + (item.isRaise ? "컬러인쇄" : item.colorType === "dark" ? "다크" : "화이트");
    const sizeStr = isPresetItem ? "" : (
      item.widthMm && item.heightMm
        ? `${item.widthMm}×${item.heightMm}mm${item.thickness ? `, 두께 ${item.thickness}` : ""}`
        : item.thickness ? `두께 ${item.thickness}` : ""
    );
        // 도눔 박스(4구/5구/9구): key("도눔4구주문인쇄") / label("도눔 4구 주문제작+인쇄") 모두 매칭
        const doneumBox = item.productType.match(/^도눔\s?([459])구\s?(기성|주문)/);
        const doneumBoxKind = doneumBox ? (doneumBox[2] === "기성" ? "기성" : item.productType.includes("인쇄") ? "주문제작+인쇄" : "주문제작") : "";
        const productName = (item.nickname ? `[${item.nickname}] ` : "") + (doneumBox
          ? `도눔 ${doneumBox[1]}구 박스(${doneumBoxKind}, ${item.colorType === "dark" ? "다크" : "화이트"})`
          : (sizeStr ? `${colorLabel}(${sizeStr})` : colorLabel));
   // 롤리팝레이즈-별도: 인쇄제판 단가에 합산 (plateCost / quantity, 10원 단위 올림)
   const isRollipopRaize = item.productType === "롤리팝레이즈-별도";
   const platePerUnit = (isRollipopRaize && item.plateCost > 0 && item.quantity > 0)
     ? Math.ceil(item.plateCost / item.quantity / 10) * 10
     : 0;
   const unitPrice = (inputMode === "manual" ? item.manualV : item.V) + platePerUnit;
   if (!unitPrice || !item.quantity) continue;

   const supply = unitPrice * item.quantity;
   const vat = Math.round(supply * 0.1);
   lineItems.push({ name: productName, qty: fmt(item.quantity), unit: unitPrice, supply, vat, total: supply + vat });

   // 성형틀 (moldCost > 0)
   if (item.moldCost > 0) {
     lineItems.push({
       name: "성형틀 (최초 1회)", qty: "1",
       unit: item.moldCost, supply: item.moldCost,
       vat: Math.round(item.moldCost * 0.1),
       total: item.moldCost + Math.round(item.moldCost * 0.1),
     });
   }

   // 인쇄제판 — 롤리팝레이즈-별도는 단가에 합산했으므로 제외, 그 외 기존 방식 유지
   if (item.plateCost > 0 && !item.isRaise && !isRollipopRaize) {
     lineItems.push({
       name: "인쇄제판 (최초 1회)", qty: "1",
       unit: item.plateCost, supply: item.plateCost,
       vat: Math.round(item.plateCost * 0.1),
       total: item.plateCost + Math.round(item.plateCost * 0.1),
     });
   }
  }

  // 아이스박스 — iceboxItems가 있으면 종류별 개별 행, 없으면 기존 단일 행 (목록 불러오기 호환)
  if (iceboxItems && iceboxItems.length > 0) {
    for (const ic of iceboxItems) {
      if (ic.qty <= 0) continue;
      const total = ic.price * ic.qty;
      const supply = Math.round(total / 1.1);
      const vat = total - supply;
      lineItems.push({ name: `아이스박스/택배포장(5~10월) - ${ic.label}`, qty: String(ic.qty), unit: ic.price, supply, vat, total });
    }
  } else if (iceboxPrice > 0) {
    const qty = iceboxQty ?? 1;
    const supply = Math.round(iceboxPrice / 1.1);
    const vat = iceboxPrice - supply;
    const unitPrice = Math.round(supply / qty);
    lineItems.push({ name: "아이스박스/택배포장(5~10월)", qty: String(qty), unit: unitPrice, supply, vat, total: iceboxPrice });
  }

  // 택배비 — deliveryItems가 있으면 종류별 개별 행, 없으면 기존 단일 행 (목록 불러오기 호환)
  if (deliveryItems && deliveryItems.length > 0) {
    for (const dv of deliveryItems) {
      if (dv.qty <= 0) continue;
      const total = dv.price * dv.qty;
      const supply = Math.round(total / 1.1);
      const vat = total - supply;
      lineItems.push({ name: `택배비 (${dv.label})`, qty: String(dv.qty), unit: dv.price, supply, vat, total });
    }
  } else if (deliveryPrice > 0) {
    const qty = deliveryQty ?? 1;
    const supply = Math.round(deliveryPrice / 1.1);
    const vat = deliveryPrice - supply;
    const unitPrice = Math.round(supply / qty);
    lineItems.push({ name: "택배비", qty: String(qty), unit: unitPrice, supply, vat, total: deliveryPrice });
  }

  const sumSupply = lineItems.reduce((a, r) => a + r.supply, 0);
  const sumVat    = lineItems.reduce((a, r) => a + r.vat, 0);
  const sumTotal  = lineItems.reduce((a, r) => a + r.total, 0);
  const emptyRows = Math.max(0, 8 - lineItems.length);

  // ── 파일명 생성 ──
  function makeFileName(): string {
    const today = docDate.replace(/-/g, "");
    const safe = (s: string) => s.replace(/[\\/:*?"<>|×x]/g, "x").replace(/\s+/g, "_").slice(0, 20);
    const first = items[0];
    if (!first) return `${today}-${safe(customerName)}-${docLabel}`;
    // 전사지 전용 파일명
    if (first.productType === "전사지") {
      const qty = first.quantity ? `${first.quantity}장` : "";
      return [today, safe(customerName), "전사지", qty, docLabel].filter(Boolean).join("-");
    }
    // 도눔 박스(4구/5구/9구) 전용 파일명 — 예) 20261102-업체-도눔5구-주문제작+인쇄-50박스-견적서
    const firstBox = first.productType.match(/^도눔\s?([459])구\s?(기성|주문)/);
    if (firstBox) {
      const boxKind = firstBox[2] === "기성" ? "기성" : first.productType.includes("인쇄") ? "주문제작+인쇄" : "주문제작";
      const boxQty = first.quantity ? `${first.quantity}박스` : "";
      return [today, safe(customerName), `도눔${firstBox[1]}구`, boxKind, boxQty, docLabel].filter(Boolean).join("-");
    }
    const isDoneumFirst = first.productType.includes("도눔");
    const colorLabel = (isDoneumFirst ? "도눔-" : "") + (first.isRaise ? "컬러인쇄" : first.colorType === "dark" ? "다크" : "화이트");
    const sizeStr = first.widthMm && first.heightMm ? `${first.widthMm}x${first.heightMm}mm` : "";
    const qty = first.quantity ? `${first.quantity}개` : "";
    return [today, safe(customerName), colorLabel, sizeStr, qty, docLabel].filter(Boolean).join("-");
  }

  // ── 인쇄 + 드라이브 저장 ──
  async function handlePrintAndSave() {
    doPrint();  // 브라우저 인쇄 즉시 실행

    // 드라이브 업로드 (quoteRequestId가 있을 때만)
    if (quoteRequestId) {
      setSaving(true);
      setSaveMsg("📤 구글 드라이브 저장 중...");
      try {
        const fileName = makeFileName();
        const html = buildSnapshotHtml(fileName);
        const res = await fetch("/api/trigger-quote-pdf", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            quoteRequestId,
            fileName,
            ...(isStatement ? { docType: "statement", tradeDate } : {}),
            ...(html ? { html } : {}),
          }),
        });
        if (res.ok) {
          setSaveMsg("✅ 드라이브 저장 요청 완료 (1~2분 소요)");
        } else {
          setSaveMsg("⚠️ 드라이브 저장 실패 (인쇄는 완료)");
        }
      } catch {
        setSaveMsg("⚠️ 드라이브 저장 오류 (인쇄는 완료)");
      } finally {
        setSaving(false);
      }
    }
  }

  // ── 인쇄 ──
  function doPrint() {
    const content = printRef.current;
    if (!content) return;
    const fileName = makeFileName();

    // 새 팝업 창에서 인쇄 — title이 파일명으로 정확히 지정됨
    const popup = window.open("", "_blank", "width=900,height=700");
    if (!popup) return;

    popup.document.write(`<!DOCTYPE html><html><head>
<meta charset="utf-8">
<title>${fileName}</title>
<style>
@page { size: A4 portrait; margin: 15mm 15mm 12mm 15mm; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: 'Malgun Gothic','맑은 고딕',sans-serif; font-size: 11pt; color: #111; background: #fff; }
table { border-collapse: collapse; width: 100%; }
</style>
</head><body>${content.innerHTML}</body></html>`);
    popup.document.close();
    popup.focus();
    setTimeout(() => {
      popup.print();
      setTimeout(() => popup.close(), 500);
    }, 400);
  }

  // ── 드라이브 PDF용 스냅샷 HTML (doPrint 팝업과 동일 구조, 화면 DOM은 건드리지 않음) ──
  // - 이미지 상대경로 → 절대경로 (Actions 러너는 file://로 열기 때문)
  // - 폰트: 러너에는 맑은고딕이 없어 NanumGothic 추가
  function buildSnapshotHtml(fileName: string): string | null {
    const content = printRef.current;
    if (!content) return null;
    const clone = content.cloneNode(true) as HTMLElement;
    clone.querySelectorAll("img").forEach(img => {
      const src = img.getAttribute("src");
      if (src) img.setAttribute("src", new URL(src, window.location.origin).href);
    });
    return `<!DOCTYPE html><html><head>
<meta charset="utf-8">
<title>${fileName}</title>
<style>
@page { size: A4 portrait; margin: 15mm 15mm 12mm 15mm; }
* { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: 'Malgun Gothic','맑은 고딕','NanumGothic',sans-serif; font-size: 11pt; color: #111; background: #fff; }
table { border-collapse: collapse; width: 100%; }
</style>
</head><body>${clone.innerHTML}</body></html>`;
  }

    // ── 카톡 공유용 이미지 생성 (doPrint와 동일하게 printRef.innerHTML 사용) ──
  async function buildShareImage(fileName: string): Promise<File> {
    const content = printRef.current;
    if (!content) throw new Error("견적서 내용 없음");
    const wrap = document.createElement("div");
    wrap.style.cssText = "position:fixed;left:-9999px;top:0;width:794px;box-sizing:border-box;padding:57px 57px 45px;background:#fff;font-family:'Malgun Gothic','맑은 고딕',sans-serif;font-size:11pt;color:#111;";
    wrap.innerHTML = content.innerHTML;
    document.body.appendChild(wrap);
    try {
      const { default: html2canvas } = await import("html2canvas");
      const canvas = await html2canvas(wrap, { scale: 2, useCORS: true, backgroundColor: "#ffffff" });
      const blob = await new Promise<Blob | null>(res => canvas.toBlob(res, "image/png"));
      if (!blob) throw new Error("이미지 변환 실패");
      return new File([blob], `${fileName}.png`, { type: "image/png" });
    } finally {
      document.body.removeChild(wrap);
    }
  }

  // ── 카톡 공유 + 드라이브 저장 (기존 handlePrintAndSave와 별도) ──
  async function handleKakaoShare() {
    if (sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    const fileName = makeFileName();
    const snapshotHtml = buildSnapshotHtml(fileName);  // 공유 이미지와 같은 시점의 화면 (드라이브 보관용)
    let shared = false;
    try {
      // 1회차 클릭에서 공유 권한 만료로 실패한 경우, 만들어둔 이미지를 재사용
      const file = shareFileRef.current ?? await buildShareImage(fileName);
      shareFileRef.current = file;

      if (typeof navigator.canShare === "function" && navigator.canShare({ files: [file] })) {
        try {
          await navigator.share({ files: [file], title: fileName });
          shared = true;
          shareFileRef.current = null;
        } catch (e) {
          const name = (e as Error)?.name;
          if (name === "AbortError") {
            setSaveMsg("⚠️ 공유 취소됨 (드라이브 저장 안 함)");
          } else if (name === "NotAllowedError") {
            setSaveMsg("⚠️ 이미지 준비 완료 — 카톡 공유 버튼을 한 번 더 눌러주세요");
          } else {
            setSaveMsg("⚠️ 공유 오류 (드라이브 저장 안 함)");
          }
        }
      } else {
        // 공유 미지원 브라우저: 이미지 다운로드로 대체 (드라이브 저장은 하지 않음)
        const url = URL.createObjectURL(file);
        const a = document.createElement("a");
        a.href = url;
        a.download = file.name;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        shareFileRef.current = null;
        setSaveMsg("⚠️ 이 브라우저는 공유 미지원 — 이미지로 다운로드됨");
      }
    } catch {
      shareFileRef.current = null;
      setSaveMsg("⚠️ 이미지 생성 오류");
    }

    // 공유 성공 시에만 드라이브 PDF 저장 (handlePrintAndSave와 동일한 API/파일명)
    if (shared && quoteRequestId) {
      setSaveMsg("📤 구글 드라이브 저장 중...");
      try {
        const res = await fetch("/api/trigger-quote-pdf", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ quoteRequestId, fileName, ...(isStatement ? { docType: "statement", tradeDate } : {}), ...(snapshotHtml ? { html: snapshotHtml } : {}) }),
        });
        setSaveMsg(res.ok ? "✅ 카톡 공유 + 드라이브 저장 요청 완료 (1~2분 소요)" : "⚠️ 드라이브 저장 실패 (카톡 공유는 완료)");
      } catch {
        setSaveMsg("⚠️ 드라이브 저장 오류 (카톡 공유는 완료)");
      }
    } else if (shared) {
      setSaveMsg("✅ 카톡 공유 완료");
    }

    sharingRef.current = false;
    setSharing(false);
  }

  const cellBase: React.CSSProperties = { border: "1px solid #999", padding: "3px 5px", fontSize: 12.8 };
  const cellHead: React.CSSProperties = { ...cellBase, background: "#f0f0f0", textAlign: "center", fontWeight: "bold" };

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/40">
      {/* 상단 버튼 */}
      <div className="flex items-center justify-between bg-slate-800 px-5 py-3 text-white">
        <div className="flex items-center gap-3">
          <div className="font-semibold">{docLabel} 미리보기</div>
          {/* 문서 종류 전환 */}
          <div className="flex overflow-hidden rounded-lg border border-slate-500 text-xs">
            {(["quote", "statement"] as const).map(t => (
              <button key={t} type="button"
                onClick={() => { setDocType(t); shareFileRef.current = null; }}
                className={`px-3 py-1 ${docType === t ? "bg-white font-bold text-slate-900" : "text-slate-200 hover:bg-slate-700"}`}>
                {t === "quote" ? "견적서" : "거래명세서"}
              </button>
            ))}
          </div>
          {/* 거래일 (거래명세서일 때만) */}
          {isStatement && (
            <label className="flex items-center gap-1 text-xs">
              거래일
              <input type="date" value={tradeDate}
                onChange={e => { if (e.target.value) { setTradeDate(e.target.value); shareFileRef.current = null; } }}
                className="rounded border border-slate-500 bg-slate-700 px-2 py-0.5 text-white" />
            </label>
          )}
          {saveMsg && (
            <span className={`text-xs px-3 py-1 rounded-full ${saveMsg.startsWith("✅") ? "bg-green-700 text-green-100" : saveMsg.startsWith("📤") ? "bg-blue-700 text-blue-100" : "bg-amber-700 text-amber-100"}`}>
              {saveMsg}
            </span>
          )}
        </div>
        <div className="flex gap-2">
          <button onClick={handlePrintAndSave} disabled={saving}
            className="rounded-xl bg-blue-600 px-5 py-2 text-sm font-bold hover:bg-blue-700 disabled:opacity-60">
                        🖨️ 인쇄 / PDF 저장
          </button>
          <button onClick={handleKakaoShare} disabled={saving || sharing}
            className="rounded-xl bg-yellow-400 px-5 py-2 text-sm font-bold text-slate-900 hover:bg-yellow-500 disabled:opacity-60">
            {sharing ? "이미지 생성 중..." : "💬 카톡 공유 (모바일용)"}
          </button>
          <button onClick={onClose}
            className="rounded-xl bg-slate-600 px-4 py-2 text-sm hover:bg-slate-500">
            닫기
          </button>
        </div>
      </div>

      {/* 미리보기 */}
      <div className="flex-1 overflow-auto bg-slate-200 p-6">
        <div className="mx-auto bg-white shadow-xl" style={{ width: "210mm", minHeight: "297mm", padding: "15mm 15mm 12mm" }}>
          <div ref={printRef}>

            {/* 로고 */}
            <div style={{ textAlign: "center", marginBottom: 4 }}>
              <img src="/bonusmate-logo.png" alt="BONUSMATE" style={{ height: 40 }}
                onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
            </div>

            {/* 제목 */}
            <div style={{ textAlign: "center", fontSize: 22, fontWeight: "bold", letterSpacing: 8, margin: "8px 0 12px" }}>
              {isStatement ? "거 래 명 세 서" : "견 적 서"}
            </div>

            {/* 견적일 + 발신자 */}
            <table style={{ borderCollapse: "collapse", width: "100%", marginBottom: 8 }}>
              <tbody>
                <tr>
                  <td style={{ border: "none", verticalAlign: "top", width: "44%", paddingRight: 10 }}>
                    <div style={{ fontSize: 13.5, marginBottom: 4 }}>{isStatement ? "거래일" : "견적일"} : {formatDateKorean(docDate)}</div>
                    <div style={{ fontSize: customerName.length > 15 ? 12 : 15, marginBottom: 4 }}>
                      업체명 : <strong>{customerName}</strong> &nbsp; 귀중
                    </div>
                    <div style={{ fontSize: 13.5, color: "#555", marginBottom: 4 }}>{isStatement ? "아래와 같이 거래합니다." : "아래와 같이 견적합니다."}</div>
                    {!isStatement && (
                      <div style={{ fontSize: 12, color: "#c00" }}>※ 주문제작은 선결제 후 진행됩니다.</div>
                    )}
                  </td>
                  <td style={{ border: "none", verticalAlign: "top", width: "56%" }}>
                    {/* 발신자 정보: 외부 2열(발신자 | 내용), 내용 열 안에 별도 테이블 */}
                    <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 11 }}>
                      <tbody>
                        {/* 등록번호 행 */}
                        <tr>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", width: 52, padding: "3px 4px", fontSize: 10 }}>등록번호</td>
                          <td style={{ border: "1px solid #999", padding: "3px 6px" }} colSpan={3}>{OUR.business_no}</td>
                        </tr>
                        {/* 상호 + 성명 */}
                        <tr>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", padding: "3px 4px", fontSize: 10 }} rowSpan={6}>발<br/>신<br/>자</td>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", width: 52, padding: "3px 4px", fontSize: 10 }}>상호</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px" }}>{OUR.nameShort}</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px", whiteSpace: "nowrap", width: 90 }}>
                            <span style={{ paddingRight: 3, borderRight: "1px solid #bbb", marginRight: 3, fontSize: 10 }}>성명</span>
                            <span style={{ position: "relative" }}>
                              {OUR.ceo}
                              <img src="/stamp.png" alt="" style={{ position: "absolute", left: "100%", top: -4, marginLeft: -6, height: 24, opacity: 0.9 }}
                                onError={e => { (e.target as HTMLImageElement).style.display = "none"; }} />
                            </span>
                          </td>
                        </tr>
                        {/* 사업장주소 */}
                        <tr>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", padding: "3px 4px", fontSize: 10 }}>주소</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px", fontSize: 10 }} colSpan={2}>{OUR.address}</td>
                        </tr>
                        {/* 업태/종목 */}
                        <tr>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", padding: "3px 4px", fontSize: 10 }}>업태</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px" }}>{OUR.bizType}</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px", whiteSpace: "nowrap", fontSize: 10 }}>
                            <span style={{ paddingRight: 3, borderRight: "1px solid #bbb", marginRight: 3, fontSize: 10 }}>종목</span>
                            {OUR.bizItem}
                          </td>
                        </tr>
                        {/* 전화번호 */}
                        <tr>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", padding: "3px 4px", fontSize: 10 }}>전화</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px" }} colSpan={2}>{OUR.phone}</td>
                        </tr>
                        {/* 카카오/이메일 */}
                        <tr>
                        <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", padding: "3px 4px", fontSize: 10, whiteSpace: "nowrap" }}>카카오톡 ID</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px", fontSize: 10 }} colSpan={2}>
                            {OUR.kakao} &nbsp;|&nbsp; {OUR.email}
                          </td>
                        </tr>
                        {/* 입금계좌 */}
                        <tr>
                          <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", padding: "3px 4px", fontSize: 10 }}>계좌</td>
                          <td style={{ border: "1px solid #999", padding: "3px 5px", fontSize: 10, fontWeight: "bold" }} colSpan={2}>{OUR.bank}</td>
                        </tr>
                      </tbody>
                    </table>
                  </td>
                </tr>
              </tbody>
            </table>

            {/* 합계금액 */}
            <table style={{ borderCollapse: "collapse", width: "100%", marginBottom: 6 }}>
              <tbody>
                <tr>
                  <td style={{ border: "1px solid #999", background: "#f5f5f5", textAlign: "center", width: 68, fontSize: 13.5, padding: "3px 4px", whiteSpace: "nowrap" }}>합계금액</td>
                  <td style={{ border: "1px solid #999", padding: "3px 8px", fontSize: 15, fontWeight: "bold" }}>
                    금 {numberToKorean(sumTotal)}원 정 &nbsp;&nbsp; ₩ {fmt(sumTotal)}
                  </td>
                  <td style={{ border: "1px solid #999", textAlign: "center", width: 68, fontSize: 12, color: "#555", padding: "3px 4px", whiteSpace: "nowrap" }}>
                    부가세 포함
                  </td>
                </tr>
              </tbody>
            </table>

            {/* 품목 테이블 */}
            <table style={{ borderCollapse: "collapse", width: "100%", fontSize: 16.5, marginBottom: 6 }}>
              <thead>
                <tr style={{ background: "#f0f0f0" }}>
                  <th style={{ ...cellHead, width: "42%", textAlign: "left" }}>품 명</th>
                  <th style={{ ...cellHead, width: "10%" }}>수 량</th>
                  <th style={{ ...cellHead, width: "13%" }}>단 가</th>
                  <th style={{ ...cellHead, width: "14%" }}>공급가</th>
                  <th style={{ ...cellHead, width: "10%" }}>부가세</th>
                  <th style={{ ...cellHead, width: "11%" }}>합 계</th>
                </tr>
              </thead>
              <tbody>
                {lineItems.map((r, i) => (
                  <tr key={i}>
                    <td style={{ ...cellBase }}>{r.name}</td>
                    <td style={{ ...cellBase, textAlign: "center" }}>{r.qty}</td>
                    <td style={{ ...cellBase, textAlign: "right" }}>{fmt(r.unit)}</td>
                    <td style={{ ...cellBase, textAlign: "right" }}>{fmt(r.supply)}</td>
                    <td style={{ ...cellBase, textAlign: "right" }}>{fmt(r.vat)}</td>
                    <td style={{ ...cellBase, textAlign: "right" }}>{fmt(r.total)}</td>
                  </tr>
                ))}
                {Array.from({ length: emptyRows }).map((_, i) => (
                  <tr key={`e-${i}`} style={{ height: 20 }}>
                    {[0,1,2,3,4,5].map(j => <td key={j} style={{ ...cellBase }} />)}
                  </tr>
                ))}

                {/* 식품유형 */}
{/* 식품유형 — 전사지일 때 숨김 */}
{items[0]?.productType !== "전사지" && (
                  <tr>
                    <td style={{ ...cellBase, color: "#333" }} colSpan={6}>*식품유형 - {foodTypes.join(", ")}</td>
                  </tr>
                )}
{/* 기성 성형틀 사용 표시 */}
{items.some(item => item.useStockMold) && (
  <tr>
    <td style={{ ...cellBase, color: "#555" }} colSpan={6}>*기성 성형틀 사용</td>
  </tr>
)}
                {/* 주의사항 */}
                {cautions.map((c, i) => (
                  <tr key={`c-${i}`}>
                    <td style={{ ...cellBase, color: "#555" }} colSpan={6}>*{c}</td>
                  </tr>
                ))}

                {/* 메모 */}
                {memo && (
                  <tr>
                    <td style={{ ...cellBase, color: "#555" }} colSpan={6}>*{memo}</td>
                  </tr>
                )}

                {/* 소계 */}
                <tr style={{ background: "#f5f5f5", fontWeight: "bold" }}>
                  <td style={{ ...cellBase, textAlign: "center" }} colSpan={3}>소 계</td>
                  <td style={{ ...cellBase, textAlign: "right" }}>{fmt(sumSupply)}</td>
                  <td style={{ ...cellBase, textAlign: "right" }}>{fmt(sumVat)}</td>
                  <td style={{ ...cellBase, textAlign: "right" }}>{fmt(sumTotal)}</td>
                </tr>
              </tbody>
            </table>

            {/* 비고 */}
            <div style={{ fontSize: 12.8, marginTop: 8 }}>
              <div style={{ fontWeight: "bold", marginBottom: 4 }}>[비 고]</div>
              <p style={{ margin: "2px 0" }}>* 세금계산서 발행시 사업자등록증을 이메일로 보내주세요</p>
              <p style={{ margin: "2px 0", color: "#c00", fontWeight: "bold" }}>* 주문제작은 선결제입니다.</p>
            </div>

            {/* 푸터 */}
            <div style={{ textAlign: "center", fontSize: 12, color: "#555", marginTop: 14, borderTop: "1px solid #ddd", paddingTop: 8 }}>
              {OUR.name}(카카오플러스) &nbsp; {OUR.website} &nbsp; 전화 {OUR.phone}
            </div>

          </div>
        </div>
      </div>
    </div>
  );
}
