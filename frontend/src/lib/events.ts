// 문서의 이벤트 스트림(SSE). EventSource는 로그인 헤더를 못 붙이므로 fetch로 읽고, 끊기면 다시 잇는다.
// 서비스 서버는 10분마다 스트림을 끝낸다(다시 이을 때 로그인·권한을 다시 확인한다) — 그것도 여기서 이어진다.
import { api } from "./api";
import { apiFetch } from "./auth";
import { readSse, type SseEvent } from "./sse";

const RETRY_MS = [1000, 2000, 5000, 10_000];

export function openEvents(documentId: string, onEvent: (e: SseEvent) => void, onDown: () => void): () => void {
  const abort = new AbortController();
  void (async () => {
    let failures = 0;
    while (!abort.signal.aborted) {
      try {
        const res = await apiFetch(api.eventsUrl(documentId), { cache: "no-store", headers: { Accept: "text/event-stream" }, signal: abort.signal });
        if (res.status === 403 || res.status === 404) return onDown(); // 지워진 문서·막힌 계정: 다시 물어도 같다
        if (!res.ok) throw new Error(String(res.status));
        await readSse(res, (e) => {
          failures = 0;
          if (!abort.signal.aborted) onEvent(e);
        });
      } catch {}
      if (abort.signal.aborted) return;
      onDown();
      await new Promise((r) => setTimeout(r, RETRY_MS[Math.min(failures++, RETRY_MS.length - 1)]));
    }
  })();
  return () => abort.abort();
}
