import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ aiWorkspaces: vi.fn(), aiWorkspace: vi.fn(), connectAiWorkspace: vi.fn(), selectAiWorkspace: vi.fn(), chat: vi.fn(), chatModels: vi.fn() }));
vi.mock("@/lib/api", () => ({ api: { ...calls, chatHistory: () => Promise.resolve({ messages: [] }), clearChatHistory: () => Promise.resolve({ ok: true }) }, apiError: async (r: Response) => new Error(String(r.status)) }));

import { session } from "@/lib/auth";
import { ChatPanel } from "./ChatPanel";

const team = (over = {}) => ({ id: "org_a", name: "디자인팀", role_label: "소유자", can_connect: true, can_top_up: true, ...over });
const list = (items: unknown[], selected: string | null = "org_a") => ({ enabled: true, items, selected, account_url: "https://my.core.today" });
const open = () => render(<ChatPanel documentId="doc-1" onChanged={() => {}} />);

describe("워크스페이스 크레딧으로 AI 쓰기", () => {
  beforeEach(() => {
    Object.values(calls).forEach((f) => f.mockReset());
    calls.chatModels.mockResolvedValue({ models: [], default: "claude-sonnet-5-5", docs: "" });
    calls.selectAiWorkspace.mockResolvedValue({ ok: true });
    session.open("user_a", async () => "t");
  });
  afterEach(() => session.close());

  it("소유자가 연결하면 그 워크스페이스로 보내고, 키를 묻지 않는다", async () => {
    calls.aiWorkspaces.mockResolvedValue(list([team()]));
    calls.aiWorkspace.mockResolvedValue({ connected: false, credits: null, blocked: false });
    calls.connectAiWorkspace.mockResolvedValue({ connected: true, credits: 1234.5, blocked: false });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "AI 연결하기" }));
    await screen.findByText(/‘디자인팀’ 워크스페이스의 크레딧에서 차감됩니다.*1,234/);
    expect(screen.queryByLabelText("core.today API 키")).toBeNull();
    expect(screen.queryByRole("button", { name: "키 지우기" })).toBeNull();

    calls.aiWorkspace.mockResolvedValue({ connected: true, credits: 1200, blocked: false });
    calls.chat.mockResolvedValue(new Response('event: text\ndata: {"text":"네."}\n\nevent: end\ndata: {}\n\n', { status: 200 }));
    fireEvent.change(screen.getByLabelText("AI에게 보낼 글"), { target: { value: "안녕" } });
    fireEvent.click(screen.getByRole("button", { name: "보내기" }));
    await screen.findByText("네.");
    expect(calls.chat.mock.calls[0][0]).toBeNull();
    expect(calls.chat.mock.calls[0][1]).toMatchObject({ workspace_id: "org_a", message: "안녕" });
    await screen.findByText(/1,200/); // 보낸 뒤 남은 크레딧을 다시 읽는다
  });

  it("구성원에게는 연결 단추 대신 부탁할 사람을 알린다", async () => {
    calls.aiWorkspaces.mockResolvedValue(list([team({ can_connect: false, role_label: "구성원" })]));
    calls.aiWorkspace.mockResolvedValue({ connected: false, credits: null, blocked: false });
    open();
    await screen.findByText(/소유자나 관리자에게 연결을 부탁하세요/);
    expect(screen.queryByRole("button", { name: "AI 연결하기" })).toBeNull();
    expect(screen.queryByLabelText("AI에게 보낼 글")).toBeNull();
  });

  it("워크스페이스가 없으면 만들러 보낸다", async () => {
    calls.aiWorkspaces.mockResolvedValue(list([], null));
    open();
    expect(await screen.findByRole("link", { name: "워크스페이스 만들기" })).toHaveAttribute("href", expect.stringContaining("https://my.core.today/workspaces/new?return_to="));
  });

  it("여럿이면 고르고, 잔액을 읽지 못하면 0이라고 하지 않는다", async () => {
    calls.aiWorkspaces.mockResolvedValue(list([team(), team({ id: "org_b", name: "영업팀" })]));
    calls.aiWorkspace.mockImplementation((id: string) => Promise.resolve({ connected: true, credits: id === "org_a" ? 5 : null, blocked: false }));
    open();
    fireEvent.change(await screen.findByLabelText("사용료를 낼 워크스페이스"), { target: { value: "org_b" } });
    const line = await screen.findByText(/‘영업팀’ 워크스페이스의 크레딧에서/);
    expect(line).not.toHaveTextContent("남은 크레딧");
    expect(calls.selectAiWorkspace).toHaveBeenCalledWith("org_b");
  });

  it("서버가 워크스페이스를 쓰지 않으면 예전처럼 키를 묻는다", async () => {
    calls.aiWorkspaces.mockResolvedValue({ enabled: false, items: [], selected: null, account_url: "" });
    open();
    await screen.findByLabelText("core.today API 키");
    await waitFor(() => expect(calls.aiWorkspace).not.toHaveBeenCalled());
  });

  it("불러오지 못하면 이유와 다시 시도를 보인다", async () => {
    calls.aiWorkspaces.mockRejectedValueOnce(new Error("503 계정 서버에 연결하지 못했습니다.")).mockResolvedValue(list([], null));
    open();
    await screen.findByText(/^계정 서버에 연결하지 못했습니다/);
    fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
    await screen.findByRole("link", { name: "워크스페이스 만들기" });
  });
});
