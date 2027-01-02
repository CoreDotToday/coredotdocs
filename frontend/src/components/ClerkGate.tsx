"use client";

// 코어닷투데이 공용 계정(Clerk)으로 로그인한 회원에게만 편집기를 보인다.
// 서버 쪽 Clerk SDK와 비밀 키는 쓰지 않는다: Next 서버는 문서를 읽지 않고, 토큰은 백엔드가 직접 검증한다.
import { koKR } from "@clerk/localizations";
import { ClerkFailed, ClerkProvider, SignIn, useAuth, UserButton } from "@clerk/react";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import { session } from "@/lib/auth";
import { AccountContext, GateNotice } from "./AuthGate";

/** 이름·사진·핸들의 원본은 코어닷 계정이다 (coredot-account L3): 프로필 편집은 그쪽으로 보낸다 */
const PROFILE_URL = "https://my.core.today/profile";
const account = <UserButton userProfileMode="navigation" userProfileUrl={PROFILE_URL} />;

export function ClerkGate({ publishableKey, children }: { publishableKey: string; children: ReactNode }) {
  return (
    <ClerkProvider publishableKey={publishableKey} localization={koKR} afterSignOutUrl="/">
      <ClerkFailed>
        <GateNotice>로그인 화면을 불러오지 못했습니다. 인터넷 연결이나 광고 차단 설정을 확인하고 새로 고치세요.</GateNotice>
      </ClerkFailed>
      <Gate>{children}</Gate>
    </ClerkProvider>
  );
}

function Gate({ children }: { children: ReactNode }) {
  const { isLoaded, userId, getToken } = useAuth();
  const opened = useSyncExternalStore(session.subscribe, session.userId, () => null);

  useEffect(() => {
    if (!isLoaded) return;
    const before = session.userId();
    if (before && before !== userId) {
      // 로그아웃했거나 다른 계정으로 바뀌었다: 메모리에 남은 탭·편집기를 새 사람에게 보이지 않게 처음부터 연다
      session.close();
      window.location.replace("/");
      return;
    }
    if (userId) session.open(userId, getToken);
  }, [isLoaded, userId, getToken]);

  if (!isLoaded) return <GateNotice>불러오는 중…</GateNotice>;
  if (!userId) return <SignInPage />;
  if (opened !== userId) return <GateNotice>문서를 여는 중…</GateNotice>;
  return <AccountContext.Provider value={account}>{children}</AccountContext.Provider>;
}

function SignInPage() {
  return (
    <main className="gate">
      <header className="gate-head">
        <h1>Core.Docs</h1>
        <p>한글·Word 문서를 열고, AI와 함께 고칩니다.</p>
      </header>
      <SignIn routing="hash" withSignUp fallbackRedirectUrl={window.location.href} signUpFallbackRedirectUrl={window.location.href} />
    </main>
  );
}
