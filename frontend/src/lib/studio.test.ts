import { describe, expect, it } from "vitest";
import { editSeqSource, studioChangeSeq } from "./studio";

describe("studioChangeSeq", () => {
  it("선택 문맥이 되면 그 changeSeq, 엔진이 던지면(표 칸 안 캐럿) 문서 상태의 changeSeq", async () => {
    const ok = { getSelectionContext: async () => ({ changeSeq: 7 }) as never, getDocumentState: async () => ({ changeSeq: 99 }) as never };
    expect(await studioChangeSeq(ok)).toBe(7);
    const broken = {
      getSelectionContext: async () => {
        throw new Error("렌더링 오류: 문단 (sec=0, para=3)이 페이지에 없습니다");
      },
      getDocumentState: async () => ({ changeSeq: 99 }) as never,
    };
    expect(await studioChangeSeq(broken)).toBe(99);
  });
});

describe("editSeqSource", () => {
  const studio = { getSelectionContext: async () => ({ changeSeq: 7 }) as never, getDocumentState: async () => ({ changeSeq: 99 }) as never };

  it("플러그인의 editSeq를 쓴다 — 그림 크기·개체 속성처럼 스튜디오의 changeSeq가 세지 않는 편집도 번호가 바뀐다", async () => {
    let edits = 0;
    const seq = editSeqSource({ editSeq: async () => edits });
    expect(await seq(studio)).toBe(0);
    edits = 3; // 그림 모서리를 끌었다: changeSeq는 7 그대로
    expect(await seq(studio)).toBe(3);
  });

  it("플러그인이 없거나(공개 미러) 옛 플러그인이면 changeSeq로 물러서고, 그 뒤로는 번호를 섞지 않는다", async () => {
    let fail = true;
    const seq = editSeqSource({
      editSeq: async () => {
        if (fail) throw new Error("plugin not found");
        return 1;
      },
    });
    expect(await seq(studio)).toBe(7);
    fail = false; // 뒤늦게 답해도 changeSeq를 계속 쓴다
    expect(await seq(studio)).toBe(7);
    expect(await editSeqSource(null)(studio)).toBe(7);
  });
});
