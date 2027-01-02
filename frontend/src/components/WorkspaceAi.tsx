"use client";

// AI 사용료를 낼 워크스페이스 고르기·연결하기. 고객용 서비스에서만 쓴다 — 데스크톱·로컬 웹판은 회원이 자기 키를 넣는다.
import { useCallback, useEffect, useState } from "react";
import { api, type AiWorkspaces, type WorkspaceStatus } from "@/lib/api";
import { session } from "@/lib/auth";

const reason = (e: unknown) => (e instanceof Error ? e.message.replace(/^\d{3} /, "") : String(e));

export function useWorkspaceAi() {
  const [info, setInfo] = useState<AiWorkspaces | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const [error, setError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const signedIn = session.userId() !== null;

  const load = useCallback(async () => {
    setError("");
    try {
      const r = await api.aiWorkspaces();
      setInfo(r);
      setSelected((prev) => (r.items.some((w) => w.id === prev) ? prev : r.selected));
    } catch (e) {
      setError(reason(e));
    }
  }, []);
  useEffect(() => {
    if (signedIn) void Promise.resolve().then(load);
  }, [signedIn, load]);

  const refresh = useCallback(async () => {
    if (!selected) return;
    try {
      setStatus(await api.aiWorkspace(selected));
      setError("");
    } catch (e) {
      setError(reason(e));
    }
  }, [selected]);
  useEffect(() => {
    let alive = true;
    if (selected)
      api.aiWorkspace(selected).then(
        (s) => alive && setStatus(s),
        (e) => alive && setError(reason(e)),
      );
    return () => {
      alive = false;
    };
  }, [selected]);

  // 충전하거나 새로 만들고 돌아오면 다시 읽는다
  useEffect(() => {
    if (!signedIn) return;
    const onFocus = () => void (selected ? refresh() : load());
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [signedIn, selected, refresh, load]);

  return {
    /** null: 아직 모름. false: 회원이 자기 키를 넣는 방식 */
    enabled: signedIn ? (info?.enabled ?? null) : false,
    info,
    current: info?.items.find((w) => w.id === selected) ?? null,
    status,
    error,
    connecting,
    load,
    refresh,
    select(id: string) {
      setStatus(null);
      setError("");
      setSelected(id);
      api.selectAiWorkspace(id).catch(() => {}); // 다음에 먼저 고를 곳을 기억할 뿐이다
    },
    async connect() {
      if (!selected) return;
      setConnecting(true);
      setError("");
      try {
        setStatus(await api.connectAiWorkspace(selected));
      } catch (e) {
        setError(reason(e));
      } finally {
        setConnecting(false);
      }
    },
  };
}

export type WorkspaceAi = ReturnType<typeof useWorkspaceAi>;

export function WorkspaceBar({ ai, busy }: { ai: WorkspaceAi; busy: boolean }) {
  const { info, current, status, error } = ai;
  if (!info) {
    return error ? (
      <p className="is-error" role="alert">
        {error}{" "}
        <button type="button" className="link" onClick={ai.load}>
          다시 시도
        </button>
      </p>
    ) : (
      <p className="muted">워크스페이스를 불러오는 중…</p>
    );
  }
  const back = encodeURIComponent(window.location.origin + "/");
  if (!current) {
    return (
      <div className="tool-form">
        <p>AI 사용료는 워크스페이스의 크레딧에서 차감됩니다. 먼저 워크스페이스를 만들어 주세요.</p>
        <a href={`${info.account_url}/workspaces/new?return_to=${back}`} target="_blank" rel="noreferrer">
          워크스페이스 만들기
        </a>
      </div>
    );
  }
  return (
    <div className="tool-form workspace-ai">
      {info.items.length > 1 && (
        <label>
          <span>사용료를 낼 워크스페이스</span>
          <select value={current.id} onChange={(e) => ai.select(e.target.value)} disabled={busy || ai.connecting}>
            {info.items.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {!status && !error && <p className="muted">연결을 확인하는 중…</p>}
      {status?.connected && (
        <p className="muted">
          AI 사용료는 ‘{current.name}’ 워크스페이스의 크레딧에서 차감됩니다.
          {status.credits !== null && ` 남은 크레딧 ${Math.floor(status.credits).toLocaleString()}`}{" "}
          <a href={`${info.account_url}/billing?return_to=${back}`} target="_blank" rel="noreferrer">
            크레딧 채우기
          </a>
        </p>
      )}
      {status && !status.connected && current.can_connect && (
        <>
          <p>‘{current.name}’ 워크스페이스에 AI를 연결하면 모든 구성원이 이 워크스페이스의 크레딧으로 AI를 쓸 수 있습니다.</p>
          <button type="button" onClick={ai.connect} disabled={ai.connecting}>
            {ai.connecting ? "연결하는 중…" : "AI 연결하기"}
          </button>
        </>
      )}
      {status && !status.connected && !current.can_connect && <p>‘{current.name}’ 워크스페이스에는 아직 AI가 연결되어 있지 않습니다. 소유자나 관리자에게 연결을 부탁하세요.</p>}
      {error && (
        <p className="is-error" role="alert">
          {error}{" "}
          <button type="button" className="link" onClick={ai.refresh}>
            다시 시도
          </button>
        </p>
      )}
    </div>
  );
}
