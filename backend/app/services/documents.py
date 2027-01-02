"""문서 수명: 업로드 → 리비전 → 블록 인덱스 → 편집(새 리비전) → 되돌리기(과거 리비전 복제)."""

from __future__ import annotations

import uuid
from dataclasses import dataclass

from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session, defer

from .. import limits
from ..config import settings
from ..engine.errors import CommandError, EngineError
from ..engine.hwpx import HwpxDocument, table_grid
from ..engine.loader import create_blank, detect_format, load_document, same_package_content
from ..engine.preview import drop_docx_thumbnail
from ..models import Asset, BlockIndex, Document, Revision, ToolCall
from .events import bus


class NotFound(Exception):
    pass


def assert_owner(owner: str | None) -> None:
    """서비스 모드에서 소유자 없이 문서를 읽으려는 코드는 버그다: 모든 문서를 여는 대신 실패한다."""
    if owner is None and settings.auth_mode != "local":
        raise RuntimeError("서비스 모드에서 소유자 없이 문서를 다루려 했습니다.")


@dataclass
class Loaded:
    document: Document
    revision: Revision
    hwpx: object  # HwpxDocument 또는 DocxDocument (같은 인터페이스)


class DocumentService:
    """owner가 있으면 그 회원의 문서만 보인다 — 남의 문서는 없는 문서와 같다(NotFound). None은 로컬 모드(모든 문서)."""

    def __init__(self, db: Session, owner: str | None = None):
        assert_owner(owner)
        self.db = db
        self.owner = owner

    # 조회 ------------------------------------------------------------------

    def list(self) -> list[tuple[Document, int]]:
        """(문서, 머리 리비전 번호). 번호만 읽는다 — 리비전 행을 읽으면 목록을 볼 때마다 모든 문서의 파일이 딸려 온다."""
        stmt = select(Document, Revision.seq).join(Revision, Revision.id == Document.head_revision_id).order_by(Document.updated_at.desc())
        if self.owner is not None:
            stmt = stmt.where(Document.owner_id == self.owner)
        return [(d, seq) for d, seq in self.db.execute(stmt)]

    def get(self, document_id: uuid.UUID) -> Document:
        doc = self.db.get(Document, document_id)
        if doc is None or (self.owner is not None and doc.owner_id != self.owner):
            raise NotFound(str(document_id))
        return doc

    def visible(self, document_id: uuid.UUID | None) -> bool:
        try:
            return document_id is not None and self.get(document_id) is not None
        except NotFound:
            return False

    def throttle_create(self) -> None:
        """새 파일을 읽어 들이기 전에 부른다 — 파일을 푸는 일이 무겁다."""
        try:
            limits.hit(self.owner, "create")
        except limits.RateLimited as e:
            raise CommandError(str(e), "RATE_LIMITED") from e

    def check_quota(self, adding: int, documents: int = 0) -> None:
        """회원당 한도. 새로 들어오는 것에만 건다: 이미 연 문서의 저장을 막으면 쓰던 글을 잃는다."""
        if self.owner is None:
            return
        if documents and settings.user_max_documents:
            have = self.db.scalar(select(func.count()).select_from(Document).where(Document.owner_id == self.owner)) or 0
            if have + documents > settings.user_max_documents:
                raise CommandError(f"문서는 {settings.user_max_documents}개까지 둘 수 있습니다. 쓰지 않는 문서를 지운 뒤 다시 시도하세요.", "QUOTA_EXCEEDED")
        if settings.user_max_storage_mb:
            mine = select(Document.id).where(Document.owner_id == self.owner)
            used = sum(self.db.scalar(select(func.coalesce(func.sum(func.length(col)), 0)).where(table.document_id.in_(mine))) or 0 for table, col in ((Revision, Revision.content), (Asset, Asset.data)))
            if used + adding > settings.user_max_storage_mb * 1024 * 1024:
                raise CommandError(f"저장 공간 {settings.user_max_storage_mb / 1024:g}GB를 다 썼습니다. 쓰지 않는 문서를 지운 뒤 다시 시도하세요.", "QUOTA_EXCEEDED")

    def head(self, document: Document) -> Revision:
        rev = self.db.get(Revision, document.head_revision_id) if document.head_revision_id else None
        if rev is None:
            raise NotFound(f"{document.id}: head revision")
        return rev

    def load(self, document_id: uuid.UUID) -> Loaded:
        doc = self.get(document_id)
        rev = self.head(doc)
        return Loaded(doc, rev, load_document(rev.content, doc.filename))

    def revisions(self, document_id: uuid.UUID) -> list[Revision]:
        """목록용. 파일 내용은 읽지 않는다 — 편집할 때마다 불리는데 과거 파일이 모두 딸려 온다."""
        self.get(document_id)
        return list(self.db.scalars(select(Revision).options(defer(Revision.content)).where(Revision.document_id == document_id).order_by(Revision.seq)))

    # 생성 ------------------------------------------------------------------

    def create(self, filename: str, data: bytes, title: str | None = None) -> Document:
        self.throttle_create()
        # 옛 HWP(.hwp, OLE)는 서버 쪽 rhwp 사이드카(Node)로 HWPX로 바꿔 받는다. 사이드카가 없으면 전처럼 안내한다.
        if data[:4] == b"\xd0\xcf\x11\xe0" or filename.lower().endswith(".hwp"):
            from ..engine import rhwp_node

            converted = rhwp_node.hwp_to_hwpx(data)
            if converted is not None:
                data = converted
                filename = filename[:-4] + ".hwpx" if filename.lower().endswith(".hwp") else filename
        fmt = detect_format(data, filename)
        parsed = load_document(data, filename)  # 형식 검증 (EngineError)
        self.check_quota(len(data), documents=1)
        doc = Document(owner_id=self.owner, title=title or _title_from(filename), filename=filename, format=fmt)
        self.db.add(doc)
        self.db.flush()
        self._new_revision(doc, data, actor="user", summary="업로드", command=None, hwpx=parsed)
        self.db.commit()
        return doc

    def create_blank(self, title: str, markdown: str, fmt: str = "hwpx", actor: str = "user") -> Document:
        from ..engine import commands

        self.throttle_create()
        parsed = create_blank(fmt, title)
        if markdown.strip():
            commands.insert_content(parsed, markdown)
        data = parsed.to_bytes()
        safe = "".join(ch for ch in title if ch not in '\\/:*?"<>|').strip()[:80] or "새 문서"
        self.check_quota(len(data), documents=1)
        doc = Document(owner_id=self.owner, title=title[:300], filename=f"{safe}.{fmt}", format=fmt)
        self.db.add(doc)
        self.db.flush()
        self._new_revision(doc, data, actor=actor, summary="새 문서", command={"tool": "create_document", "arguments": {"title": title, "format": fmt}}, hwpx=load_document(data, doc.filename))
        self.db.commit()
        return doc

    def delete(self, document_id: uuid.UUID) -> None:
        """문서와 그 문서에서 나온 것을 모두 지운다: 리비전·검색 인덱스·채팅은 외래 키로, 올린 그림과 도구 기록(문서 글이 들어 있다)은 여기서."""
        doc = self.get(document_id)
        self.db.execute(delete(Asset).where(Asset.document_id == doc.id))
        self.db.execute(delete(ToolCall).where(ToolCall.document_id == doc.id))
        self.db.delete(doc)
        self.db.commit()

    # 편집 ------------------------------------------------------------------

    def _assert_head(self, loaded: Loaded) -> None:
        """loaded를 읽은 뒤 다른 쪽(편집기 올리기 등)이 리비전을 만들었으면 그 위에 덮어쓰지 않는다."""
        self.db.expire(loaded.document)
        if loaded.document.head_revision_id != loaded.revision.id:
            head = self.head(loaded.document)
            raise CommandError(f"도구가 읽은 뒤 문서가 리비전 {head.seq}로 바뀌었습니다. 다시 읽고 다시 부르세요.", "STALE_REVISION")

    def commit_edit(self, loaded: Loaded, *, actor: str, summary: str, command: dict | None, blocks: list[int], place: dict | None = None, skip_unchanged: bool = False) -> Revision | None:
        """고친 HwpxDocument를 새 리비전으로 저장하고 이벤트를 발행한다. place는 첫 변경 자리(편집기가 화면을 옮긴다).

        skip_unchanged면, 고친 결과가 읽은 리비전과 같은 내용일 때 리비전을 만들지 않고 None을 돌려준다 — 문서를 그대로 둔 편집은
        편집이 아니다(같은 글로 바꾸기, 이미 그 서식인 문단에 같은 서식 주기). 리비전으로 남기면 AI는 고쳤다고 믿고, 되돌리기는
        그 빈 리비전을 되돌리느라 정작 되돌리려던 앞의 편집을 남긴다. 비교는 같은 엔진으로 다시 쓴 원본과 한다(직렬화 차이를 빼려고).
        """
        self._assert_head(loaded)
        data = loaded.hwpx.to_bytes()
        if skip_unchanged and same_package_content(data, load_document(loaded.revision.content, loaded.document.filename).to_bytes()):
            return None
        if loaded.document.format == "docx":
            data = drop_docx_thumbnail(data)  # HWPX는 to_bytes가 미리보기를 지금 본문에 맞춘다
        rev = self._new_revision(loaded.document, data, actor=actor, summary=summary, command=command, hwpx=load_document(data, loaded.document.filename))
        self.db.commit()
        bus.publish(loaded.document.id, "edit", revision_seq=rev.seq, actor=actor, summary=summary, blocks=blocks, tool=(command or {}).get("tool"), place=place)
        return rev

    def replace_content(self, document_id: uuid.UUID, data: bytes, *, actor: str = "user", summary: str = "편집기에서 고침", source: str = "editor", command: dict | None = None, blocks: list[int] | None = None, place: dict | None = None, client: str | None = None, base_seq: int | None = None) -> tuple[Revision, bool]:
        """화면 편집기(rhwp-studio)가 내보낸 파일 전체로 새 리비전을 만든다. 현재 내용과 같으면 리비전을 만들지 않는다.

        서버가 편집을 실행하므로
        사람이 편집기에서 고친 내용을 서버가 먼저 알아야 AI가 최신 내용 위에서 일한다. 그래서 화면이 고칠 때마다(디바운스) 올린다.
        """
        doc = self.get(document_id)
        head = self.head(doc)
        if head.content == data:
            return head, False
        parsed = load_document(data, doc.filename)  # 형식 검증
        if doc.format == "hwpx":
            # 편집기 엔진은 연 파일의 미리보기(글·첫 쪽 그림)를 그대로 다시 써 넣는다: 지운 글이 파일에 남지 않게 지금 본문에 맞춘다.
            # 맞춘 결과로 "내용이 같은가"를 다시 본다 — 편집기가 같은 내용을 다시 올려도 리비전이 늘지 않는다.
            data = parsed.with_fresh_preview(data)
        elif doc.format == "docx":
            data = drop_docx_thumbnail(data)  # 고치기 전 첫 쪽을 찍은 축소판 (engine/preview.py)
        if head.content == data:
            return head, False
        if base_seq is not None and head.seq != base_seq and (head.command or {}).get("client") != client:
            # 편집기가 알던 머리 뒤에 다른 쪽(서버 도구·다른 편집기)이 리비전을 만들었다: 마지막 쓰기가 이기게 두지 않는다.
            # 자기(client)가 만든 리비전(라이브 실행 결과를 아직 이벤트로 못 봤을 때)은 그 위에 올려도 된다.
            raise CommandError(f"편집기가 리비전 {base_seq}을 보는 동안 문서가 리비전 {head.seq}로 바뀌었습니다. 다시 읽은 뒤 올리세요.", "STALE_REVISION")
        cmd = dict(command or {"tool": "editor"})
        cmd["source"] = source
        if client:
            cmd["client"] = client
        rev = self._new_revision(doc, data, actor=actor, summary=summary, command=cmd, hwpx=parsed)
        self.db.commit()
        bus.publish(doc.id, "edit", revision_seq=rev.seq, actor=actor, summary=summary, blocks=blocks or [], tool=cmd.get("tool") if cmd.get("tool") != "editor" else None, source=source, place=place, client=client)
        return rev, True

    def rename(self, document_id: uuid.UUID, *, title: str | None = None, filename: str | None = None) -> Document:
        doc = self.get(document_id)
        if title:
            doc.title = title[:300]
        if filename:
            name = filename.rsplit("/", 1)[-1].rsplit("\\", 1)[-1][:300]
            if not name.lower().endswith(f".{doc.format}"):
                name = f"{name}.{doc.format}"
            doc.filename = name
        self.db.commit()
        return doc

    def undo(self, document_id: uuid.UUID, steps: int = 1, actor: str = "user", force: bool = False) -> Revision:
        doc = self.get(document_id)
        head = self.head(doc)
        # 되돌리기 리비전 자체도 리비전이므로, '편집 수'가 아니라 '현재 내용의 출처'를 따라간다.
        # 번호를 빼서 찾지 않고 남아 있는 리비전을 따라간다: 오래된 리비전은 정리되어 번호가 빌 수 있다 (services/retention.py).
        origin = self._origin_seq(head)
        earlier = list(self.db.scalars(select(Revision.seq).where(Revision.document_id == doc.id, Revision.seq < origin).order_by(Revision.seq.desc()).limit(steps)))
        if len(earlier) < steps:
            available = len(earlier)
            raise CommandError(f"되돌릴 편집이 {available}개뿐입니다." if available else "되돌릴 편집이 없습니다.", "NOTHING_TO_UNDO")
        target_seq = earlier[-1]
        if not force:
            # 되돌릴 구간에 사람이 편집기에서 고친 리비전이 끼어 있으면 "AI 것만" 되돌릴 수 없다 (이음오피스 foreignChanges 규칙)
            span = self.db.execute(select(Revision.seq, Revision.command).where(Revision.document_id == doc.id, Revision.seq > target_seq, Revision.seq <= origin).order_by(Revision.seq)).all()
            foreign = [r.seq for r in span if (r.command or {}).get("tool") == "editor"]
            if foreign:
                raise CommandError(f"그 뒤에 사용자가 편집기에서 고친 리비전({', '.join(map(str, foreign[:5]))})이 있어 되돌리지 않았습니다. 그것까지 되돌리려면 force: true로 다시 부르세요.", "FOREIGN_CHANGES")
            if len(span) != origin - target_seq:  # 정리된 리비전에 사람이 고친 것이 있었는지 알 수 없다
                raise CommandError(f"리비전 {target_seq}과 {origin} 사이의 오래된 기록이 정리되어, 한 단계에 여러 편집이 묶여 있습니다. 사용자가 고친 내용이 있을 수 있어 되돌리지 않았습니다. 그것까지 되돌리려면 force: true로 다시 부르세요.", "FOREIGN_CHANGES")
        target = self.db.scalar(select(Revision).where(Revision.document_id == doc.id, Revision.seq == target_seq))
        if target is None:  # 고른 뒤에 정리되었다
            raise CommandError("되돌릴 리비전이 방금 정리되었습니다. 다시 시도하세요.", "STALE_REVISION")
        rev = self._new_revision(doc, target.content, actor=actor, summary=f"{steps}단계 되돌리기 (리비전 {target_seq} 내용으로)", command={"tool": "undo_last_edit", "arguments": {"steps": steps}, "restores_seq": target_seq}, hwpx=load_document(target.content, doc.filename))
        self.db.commit()
        bus.publish(doc.id, "undo", revision_seq=rev.seq, restores_seq=target_seq, steps=steps, actor=actor)
        return rev

    def _origin_seq(self, rev: Revision) -> int:
        """이 리비전의 내용이 원래 어느 편집 리비전에서 왔는지 (되돌리기 리비전은 restores_seq를 따라간다)."""
        command = rev.command or {}
        return int(command.get("restores_seq", rev.seq))

    # 내부 ------------------------------------------------------------------

    def _new_revision(self, doc: Document, data: bytes, *, actor: str, summary: str, command: dict | None, hwpx) -> Revision:
        last = self.db.scalar(select(func.max(Revision.seq)).where(Revision.document_id == doc.id)) or 0
        rev = Revision(document_id=doc.id, seq=last + 1, content=data, actor=actor, summary=summary, command=command)
        self.db.add(rev)
        self.db.flush()
        doc.head_revision_id = rev.id
        self._index(doc, rev, hwpx)
        return rev

    def _index(self, doc: Document, rev: Revision, hwpx) -> None:
        """리비전의 블록 글을 검색 인덱스에 넣는다. 이전 리비전 인덱스는 지운다 (검색은 최신 내용만 대상)."""
        self.db.execute(delete(BlockIndex).where(BlockIndex.document_id == doc.id))
        rows: list[BlockIndex] = []
        for b in hwpx.blocks():
            if b.kind == "paragraph":
                rows.append(BlockIndex(document_id=doc.id, revision_id=rev.id, block_no=b.no, kind="paragraph", text=b.text()))
            else:
                for cell in hwpx.ops.table_grid(b.table).cells:
                    rows.append(BlockIndex(document_id=doc.id, revision_id=rev.id, block_no=b.no, kind="table", table_no=b.table_no, row_no=cell.row + 1, col_no=cell.col + 1, text=cell.text))
        self.db.add_all(rows)
        self.db.flush()


def _title_from(filename: str) -> str:
    name = filename.rsplit("/", 1)[-1]
    lower = name.lower()
    for ext in (".hwpx", ".docx"):
        if lower.endswith(ext):
            return name[: -len(ext)]
    return name
