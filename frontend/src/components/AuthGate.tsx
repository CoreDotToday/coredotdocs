"use client";

// 로그인 문. 공개 키를 받았을 때만(고객용 서비스) Clerk를 불러온다 — 데스크톱 앱과 내 컴퓨터 웹판은 인터넷 없이도 그대로 뜬다.
import dynamic from "next/dynamic";
import { createContext, type ReactNode } from "react";

const ClerkGate = dynamic(() => import("./ClerkGate").then((m) => m.ClerkGate), { ssr: false, loading: () => <GateNotice>불러오는 중…</GateNotice> });

/** 탭 줄 오른쪽에 놓을 계정 단추. 로그인이 없는 판에서는 비어 있다 */
export const AccountContext = createContext<ReactNode>(null);

export function GateNotice({ children }: { children: ReactNode }) {
  return (
    <main className="gate">
      <p className="muted" role="status">
        {children}
      </p>
    </main>
  );
}

export function AuthGate({ publishableKey, children }: { publishableKey?: string; children: ReactNode }) {
  return publishableKey ? <ClerkGate publishableKey={publishableKey}>{children}</ClerkGate> : children;
}
