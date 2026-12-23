"use client";

import React, { createContext, useContext, useState, useCallback, useEffect } from "react";
import { createClient } from "@/lib/supabase/browser";

const supabase = createClient();

// ── 타입 ──
type PinSession = {
  employeeId: string;
  employeeName: string;
  expiresAt: number; // timestamp (ms)
} | null;

type PinSessionContextType = {
  session: PinSession;
  isValid: () => boolean;
  login: (employeeId: string, employeeName: string) => void;
  logout: () => void;
};

// ── Context ──
const PinSessionContext = createContext<PinSessionContextType | null>(null);

export function PinSessionProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<PinSession>(null);

  const isValid = useCallback(() => {
    if (!session) return false;
    return Date.now() < session.expiresAt;
  }, [session]);

  const login = useCallback((employeeId: string, employeeName: string) => {
    setSession({
      employeeId,
      employeeName,
      expiresAt: Date.now(), // 즉시 만료 — PIN은 매번 새로 인증
    });
  }, []);

  const logout = useCallback(() => {
    setSession(null);
  }, []);

  return (
    <PinSessionContext.Provider value={{ session, isValid, login, logout }}>
      {children}
    </PinSessionContext.Provider>
  );
}

export function usePinSession() {
  const ctx = useContext(PinSessionContext);
  if (!ctx) throw new Error("usePinSession must be used within PinSessionProvider");
  return ctx;
}

// ── PIN 입력 모달 컴포넌트 ──
type PinModalProps = {
  employees: { id: string; name: string; pin: string | null }[];
  onSuccess: (employeeId: string, employeeName: string, pin: string) => void; // pin: 확인된 PIN (DB 함수에서 재검증이 필요한 경우에만 사용)
  onCancel: () => void;
  title?: string;
  // [선택] PIN 확인을 직접 처리할 함수. 성공이면 null, 실패면 화면에 표시할 오류 문구를 반환.
  // 전달하지 않으면 기존처럼 verify_employee_pin으로 확인한다 (기존 화면 동작 변화 없음).
  verify?: (employeeId: string, pin: string) => Promise<string | null>;
};

export function PinModal({ employees, onSuccess, onCancel, title = "본인 확인", verify }: PinModalProps) {
  const [selectedEmployee, setSelectedEmployee] = useState<{ id: string; name: string; pin: string | null } | null>(null);
  const [pinInput, setPinInput] = useState("");
  const [pinError, setPinError] = useState("");
  const [step, setStep] = useState<"select" | "pin">("select");
  // 직급 표시용 (id → 직급). 화면 표시에만 사용하고 onSuccess로 넘기는 이름에는 섞지 않는다.
  const [positions, setPositions] = useState<Record<string, string>>({});

  useEffect(() => {
    let cancelled = false;
    supabase.from("employees").select("id,position").is("resign_date", null).then(({ data, error }) => {
      if (cancelled) return;
      if (error) {
        console.error("직급 조회 오류:", error.message); // 실패해도 이름만 표시되고 PIN 입력은 그대로 동작
        return;
      }
      const map: Record<string, string> = {};
      (data ?? []).forEach((e: { id: string; position: string | null }) => {
        if (e.position) map[e.id] = e.position;
      });
      setPositions(map);
    });
    return () => { cancelled = true; };
  }, []);

  function handleSelect(emp: { id: string; name: string; pin: string | null }) {
    setSelectedEmployee(emp);
    setPinInput("");
    setPinError("");
    setStep("pin");
  }

  function handleDigit(d: string) {
    if (pinInput.length >= 4) return;
    const next = pinInput + d;
    setPinInput(next);
    if (next.length === 4) {
      setTimeout(() => verifyPin(next), 100);
    }
  }

  async function verifyPin(pin: string) {
    if (!selectedEmployee) return;
    if (verify) {
      const err = await verify(selectedEmployee.id, pin);
      if (err) {
        setPinError(err);
        setPinInput("");
        return;
      }
      onSuccess(selectedEmployee.id, selectedEmployee.name, pin);
      return;
    }
    // PIN 비교는 DB 함수(verify_employee_pin)에서 수행 — 브라우저에서 PIN 값을 비교하지 않음
    const { data: result, error } = await supabase.rpc("verify_employee_pin", {
      p_employee_id: selectedEmployee.id,
      p_pin: pin,
    });
    if (error) {
      console.error("verify_employee_pin 오류:", error.message);
      setPinError("PIN 확인 중 오류가 발생했습니다. 다시 시도해주세요.");
      setPinInput("");
      return;
    }
    if (result === "NOT_SET") {
      setPinError("PIN이 설정되지 않았습니다.");
      setPinInput("");
      return;
    }
    if (result !== "OK") {
      setPinError("PIN이 올바르지 않습니다.");
      setPinInput("");
      return;
    }
    onSuccess(selectedEmployee.id, selectedEmployee.name, pin);
  }

  return (
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-black/50 p-4">
      <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white shadow-2xl p-6">

        {step === "select" ? (
          <>
            <div className="mb-4 font-bold text-base text-slate-700 text-center">{title}</div>
            <div className="grid grid-cols-2 gap-3">
              {employees.filter((emp) => emp.name !== "강미라").map((emp) => (
                <button key={emp.id}
                  className="rounded-2xl border-2 border-slate-200 bg-white px-4 py-4 text-center font-bold text-slate-700 hover:border-blue-400 hover:bg-blue-50 active:scale-95 transition-all"
                  onClick={() => handleSelect(emp)}>
                  {emp.name}
                  {positions[emp.id] && (
                    <span className="ml-1 text-xs font-normal text-slate-400">{positions[emp.id]}</span>
                  )}
                  <div className="mt-1 text-[10px] font-normal text-slate-400">
                    {emp.pin ? "PIN 설정됨" : "PIN 미설정"}
                  </div>
                </button>
              ))}
            </div>
            <button className="mt-4 w-full text-sm text-slate-400 hover:text-slate-600"
              onClick={onCancel}>취소</button>
          </>
        ) : (
          <>
            <button className="mb-4 text-xs text-slate-400 hover:text-slate-600"
              onClick={() => { setStep("select"); setPinInput(""); setPinError(""); }}>
              ← 다시 선택
            </button>
            <div className="mb-1 font-bold text-base text-slate-700 text-center">
              {selectedEmployee?.name}
              {selectedEmployee && positions[selectedEmployee.id] && (
                <span className="ml-1 text-sm font-normal text-slate-400">{positions[selectedEmployee.id]}</span>
              )}
            </div>
            <div className="mb-4 text-sm text-slate-500 text-center">PIN 4자리를 입력하세요</div>
            <div className="flex justify-center gap-3 mb-4">
              {[0,1,2,3].map((i) => (
                <div key={i} className={`w-10 h-10 rounded-xl border-2 flex items-center justify-center text-lg font-bold transition-all
                  ${pinInput.length > i ? "border-blue-500 bg-blue-50 text-blue-700" : "border-slate-200 bg-slate-50 text-slate-300"}`}>
                  {pinInput.length > i ? "●" : "○"}
                </div>
              ))}
            </div>
            {pinError && <div className="mb-3 text-center text-xs text-red-500">{pinError}</div>}
            <div className="grid grid-cols-3 gap-2">
              {["1","2","3","4","5","6","7","8","9","","0","⌫"].map((d, i) => (
                <button key={i}
                  className={`rounded-xl border py-3 text-lg font-semibold transition-all
                    ${d === "" ? "invisible" : "border-slate-200 bg-white hover:bg-slate-50 active:bg-slate-100 active:scale-95"}`}
                  onClick={() => {
                    if (d === "⌫") { setPinInput((p) => p.slice(0, -1)); setPinError(""); }
                    else if (d !== "") handleDigit(d);
                  }}>
                  {d}
                </button>
              ))}
            </div>
            <button className="mt-4 w-full text-sm text-slate-400 hover:text-slate-600"
              onClick={onCancel}>취소</button>
          </>
        )}
      </div>
    </div>
  );
}