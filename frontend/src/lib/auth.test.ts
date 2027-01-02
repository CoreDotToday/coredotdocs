import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { apiFetch, scopedKey, session } from "./auth";
import { openEvents } from "./events";

const reply = (status: number, body = "") => new Response(body, { status });
const sentTokens = (f: ReturnType<typeof vi.fn>) => f.mock.calls.map(([, init]) => new Headers(init?.headers).get("Authorization"));

let fetched: ReturnType<typeof vi.fn>;
beforeEach(() => vi.stubGlobal("fetch", (fetched = vi.fn(async () => reply(200)))));
afterEach(() => {
  session.close();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("로그인 세션", () => {
  it("세션이 없으면(데스크톱·내 컴퓨터) 요청과 저장 이름이 그대로다", async () => {
    await apiFetch("/x", { headers: { "X-A": "1" } });
    expect(fetched).toHaveBeenCalledWith("/x", { headers: { "X-A": "1" } });
    expect(scopedKey("k")).toBe("k");
  });

  it("세션이 있으면 원래 헤더를 지키며 토큰을 붙이고, 저장 이름을 회원마다 나눈다", async () => {
    session.open("user_a", async () => "t1");
    await apiFetch("/x", { method: "POST", headers: { "X-CDT-Key": "k" } });
    const init = fetched.mock.calls[0][1];
    expect(init.method).toBe("POST");
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({ authorization: "Bearer t1", "x-cdt-key": "k" });
    expect(scopedKey("k")).toBe("k@user_a");
  });

  it("막 만료된 토큰(401)이면 새로 받아 한 번만 다시 보낸다", async () => {
    fetched.mockImplementation(async () => reply(401));
    session.open("user_a", async (o) => (o?.skipCache ? "new" : "old"));
    expect((await apiFetch("/x")).status).toBe(401);
    expect(sentTokens(fetched)).toEqual(["Bearer old", "Bearer new"]);
  });

  it("로그아웃하면 그 회원의 API 키를 브라우저에서 지운다", () => {
    session.open("user_a", async () => "t");
    localStorage.setItem(scopedKey("cdt_api_key"), "cdt_secret");
    session.close();
    expect(localStorage.getItem("cdt_api_key@user_a")).toBeNull();
    expect(session.userId()).toBeNull();
  });
});

describe("이벤트 스트림", () => {
  it("서버가 스트림을 끝내거나 끊겨도 다시 잇고, 닫으면 멈춘다", async () => {
    vi.useFakeTimers();
    fetched.mockImplementationOnce(async () => reply(200, 'event: ready\ndata: {"type":"ready"}\n\n')).mockImplementationOnce(async () => reply(502));
    const events: string[] = [];
    const down = vi.fn();
    const close = openEvents("d1", (e) => events.push(e.event), down);
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual(["ready"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(fetched).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000);
    expect(fetched).toHaveBeenCalledTimes(3);
    close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetched).toHaveBeenCalledTimes(3);
  });

  it.each([403, 404])("%i이면 다시 묻지 않는다 (지워진 문서·막힌 계정)", async (status) => {
    vi.useFakeTimers();
    fetched.mockImplementation(async () => reply(status));
    const down = vi.fn();
    openEvents("d1", () => {}, down);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(down).toHaveBeenCalledTimes(1);
  });
});
