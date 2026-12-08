"""In-memory reference implementation of ``VoiceTranscriptRepository`` (test fixture).

Rows live under ``"voice_transcripts"`` in the owning scope's namespace, in write order. The sessions
reference owns the session rows: a write checks its target there and walks compression parents through
it, and a read drops the rows of a session that no longer exists, which is the SQLite cascade on delete.
"""

from __future__ import annotations

import re
import time
from collections.abc import Sequence
from typing import Any, Optional

from persistence import NotFound, SessionId
from persistence.conversation.voice_transcripts import VoiceCall, VoiceTranscriptRow, VoiceUtterance

from ..backend import InMemoryBackend, register_repository

__all__ = ["InMemoryVoiceTranscriptRepository", "has_voice_record"]


def has_voice_record(backend: Any, scope: Any, session_id: str) -> bool:
    """A session holding a recorded voice call is a conversation, not an empty row (the SQLite sweeps'
    and launch-stub filter's ``EXISTS (... voice_transcripts ...)``)."""
    return any(row.session_id == session_id for row in backend.scope_store(scope).get("voice_transcripts", ()))

_TOKEN_RE = re.compile(r'"[^"]*"|\S+')


def _groups(query: str) -> list[list[tuple[str, bool]]]:
    groups: list[list[tuple[str, bool]]] = [[]]
    negate_next = False
    for token in _TOKEN_RE.findall(query):
        operator = token.upper()
        if operator == "OR":
            if groups[-1]:
                groups.append([])
            negate_next = False
        elif operator == "NOT":
            negate_next = True
        elif operator not in {"AND", "NEAR"} and (term := token.strip('"').strip("*").strip()):
            groups[-1].append((term, negate_next))
            negate_next = False
    return [group for group in groups if any(not negated for _, negated in group)]


def _matches(text: str, groups: list[list[tuple[str, bool]]]) -> bool:
    # SQLite's LIKE folds ASCII case only.
    folded = text.lower()
    return any(all((term.lower() in folded) != negated for term, negated in group) for group in groups)


class InMemoryVoiceTranscriptRepository:
    """See module docstring; semantics follow persistence/conversation/voice_transcripts.py."""

    def __init__(self, backend: InMemoryBackend) -> None:
        self._backend = backend

    def _sessions(self) -> dict[str, dict[str, Any]]:
        table: dict[str, dict[str, Any]] = self._backend.scope_store(self._backend.scope).get("sessions", {})
        return table

    def _rows(self) -> list[VoiceTranscriptRow]:
        rows: list[VoiceTranscriptRow] = self._backend.scope_store(self._backend.scope).setdefault("voice_transcripts", [])
        live = self._sessions()
        rows[:] = [row for row in rows if row.session_id in live]
        return rows

    def _ancestry(self, session_id: str) -> set[str]:
        sessions, found, current = self._sessions(), {session_id}, session_id
        while (parent := (sessions.get(current) or {}).get("parent_session_id")) and parent not in found:
            if (sessions.get(parent) or {}).get("end_reason") != "compression":
                break
            found.add(parent)
            current = parent
        return found

    def record(self, session_id: SessionId, call: VoiceCall, utterances: Sequence[VoiceUtterance]) -> int:
        if session_id not in self._sessions():
            raise NotFound("session", str(session_id))
        rows, ancestry, now, written = self._rows(), self._ancestry(session_id), time.time(), 0
        for item in utterances:
            index = next((i for i, row in enumerate(rows) if row.session_id in ancestry
                          and (row.call_id, row.utterance_id) == (call.call_id, item.utterance_id)), None)
            if index is None:
                rows.append(VoiceTranscriptRow(
                    id=max((row.id for row in rows), default=0) + 1, session_id=session_id,
                    call_id=call.call_id, utterance_id=item.utterance_id, seq=item.seq, speaker=item.speaker,
                    text=item.text, delegation_id=item.delegation_id, start_ms=item.start_ms, end_ms=item.end_ms,
                    surface=call.surface, client=call.client, recorded_at=now, updated_at=now,
                    spoken_at=item.spoken_at if item.spoken_at is not None else now))
                written += 1
                continue
            old = rows[index]
            delegation_id = item.delegation_id or old.delegation_id
            end_ms = item.end_ms if item.end_ms is not None else old.end_ms
            if (old.text, old.delegation_id, old.end_ms, old.seq) == (item.text, delegation_id, end_ms, item.seq):
                continue
            rows[index] = VoiceTranscriptRow(**{**{f: getattr(old, f) for f in old.__slots__}, "text": item.text,
                                                "delegation_id": delegation_id, "end_ms": end_ms, "seq": item.seq,
                                                "updated_at": now})
            written += 1
        return written

    def read(self, session_ids: Sequence[SessionId], *, call_id: Optional[str] = None) -> tuple[VoiceTranscriptRow, ...]:
        wanted = set(session_ids)
        rows = [row for row in self._rows() if row.session_id in wanted]
        first = {}
        for row in sorted(rows, key=lambda r: r.id):
            first.setdefault(row.call_id, row.id)
        picked = [row for row in rows if call_id is None or row.call_id == call_id]
        return tuple(sorted(picked, key=lambda r: (first[r.call_id], r.seq, r.id)))

    def page(self, session_ids: Sequence[SessionId], *, limit: int,
             before: Optional[float] = None) -> tuple[VoiceTranscriptRow, ...]:
        if limit <= 0:
            return ()
        wanted = set(session_ids)
        rows = [row for row in self._rows() if row.session_id in wanted]
        began: dict[str, float] = {}
        for row in rows:
            began[row.call_id] = min(began.get(row.call_id, row.spoken_at), row.spoken_at)
        calls = sorted((call for call, at in began.items() if before is None or at < before),
                       key=lambda call: began[call], reverse=True)[:limit]
        picked = [row for row in rows if row.call_id in set(calls)]
        return tuple(sorted(picked, key=lambda r: (began[r.call_id], r.call_id, r.seq, r.id)))

    def search(self, query: str, *, limit: int, session_ids: Optional[Sequence[SessionId]] = None,
               after_ts: Optional[float] = None, before_ts: Optional[float] = None) -> tuple[VoiceTranscriptRow, ...]:
        groups = _groups(query)
        if not groups or limit <= 0:
            return ()
        scope = None if session_ids is None else set(session_ids)
        hits = [row for row in self._rows() if _matches(row.text, groups)
                and (scope is None or row.session_id in scope)
                and (after_ts is None or row.recorded_at >= after_ts)
                and (before_ts is None or row.recorded_at < before_ts)]
        return tuple(sorted(hits, key=lambda r: (r.recorded_at, r.id), reverse=True)[:limit])


register_repository("voice_transcripts", InMemoryVoiceTranscriptRepository)
