// 로그인 세션 — 고객용 서비스에서만 열린다 (components/ClerkGate.tsx). 데스크톱 앱·내 컴퓨터 웹판에는 세션이 없고 아래 함수는 그대로 통과한다.
// 서버 요청은 모두 apiFetch를 거친다: 로그인 토큰을 붙이는 곳이 하나여야 빠뜨리지 않는다.
// 경계는 서버다(backend/app/auth.py가 토큰을 검증하고 주인을 가린다) — 여기 코드는 화면을 고를 뿐이다.

type GetToken = (options?: { skipCache?: boolean }) => Promise<string | null>;

let current: { userId: string; getToken: GetToken } | null = null;
const listeners = new Set<() => void>();

export const session = {
  userId: (): string | null => current?.userId ?? null,
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  open(userId: string, getToken: GetToken) {
    current = { userId, getToken };
    listeners.forEach((l) => l());
  },
  /** 로그아웃: 함께 쓰는 컴퓨터에 API 키를 남기지 않는다 */
  close() {
    try {
      localStorage.removeItem(scopedKey("cdt_api_key"));
    } catch {}
    current = null;
    listeners.forEach((l) => l());
  },
};

/** 브라우저에 두는 값(열린 탭·최근 문서·API 키)의 이름. 한 브라우저를 여러 회원이 써도 섞이지 않게 회원마다 나눈다 */
export function scopedKey(key: string): string {
  return current ? `${key}@${current.userId}` : key;
}

export async function apiFetch(url: string, init: RequestInit = {}): Promise<Response> {
  if (!current) return fetch(url, init);
  const { getToken } = current;
  const send = async (skipCache: boolean) => {
    const headers = new Headers(init.headers);
    const token = await getToken({ skipCache });
    if (token) headers.set("Authorization", `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  };
  const res = await send(false);
  return res.status === 401 ? send(true) : res; // 토큰은 1분짜리다: 막 만료됐으면 새로 받아 한 번만 더
}
