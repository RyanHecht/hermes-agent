"""``VoiceTranscriptRepository`` on SQLite: the ``voice_transcripts`` rows of the bound profile's ``state.db``.

A write is one transaction on the store's writer: each utterance is looked up by ``(call_id, utterance_id)``
in the target session's compression ancestry (the same walk detached results dedupe on), updated in place
when found, inserted otherwise. Nothing here reads or writes ``messages``.
"""

from __future__ import annotations

import re
import sqlite3
import time
from collections.abc import Sequence
from typing import Any, Optional

from persistence import NotFound, SessionId
from persistence.conversation.voice_transcripts import VoiceCall, VoiceSpeaker, VoiceTranscriptRow, VoiceUtterance

from .._backend import SQLiteStore, register_repository, translated

__all__ = ["SQLiteVoiceTranscriptRepository"]

_COLUMNS = ("id, session_id, call_id, utterance_id, seq, speaker, text, delegation_id, start_ms, end_ms, surface, "
            "client, recorded_at, updated_at, spoken_at")

# A row written before the column existed has no ``spoken_at``: it was said about when it was stored.
_SPOKEN_AT = "COALESCE(spoken_at, recorded_at)"

# The target and every compression ancestor: an utterance first written before compaction rotated the
# conversation is the same utterance after it.
_ANCESTRY_MATCH_SQL = """WITH RECURSIVE lineage(id) AS (SELECT ? UNION
    SELECT s.parent_session_id FROM sessions s JOIN lineage l ON s.id = l.id
    JOIN sessions p ON p.id = s.parent_session_id WHERE p.end_reason = 'compression'
) SELECT v.id, v.text, v.delegation_id, v.end_ms, v.seq FROM voice_transcripts v JOIN lineage l ON v.session_id = l.id
  WHERE v.call_id = ? AND v.utterance_id = ? LIMIT 1"""

_INSERT_SQL = f"""INSERT INTO voice_transcripts ({_COLUMNS.split(', ', 1)[1]})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"""

_UPDATE_SQL = ("UPDATE voice_transcripts SET text = ?, delegation_id = ?, end_ms = ?, seq = ?, updated_at = ? "
               "WHERE id = ?")

# The boolean subset of an FTS query (session_search passes its query through): words, quoted phrases,
# OR / AND / NOT / NEAR operators.
_TOKEN_RE = re.compile(r'"[^"]*"|\S+')


def _like_term(term: str) -> str:
    escaped = term.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def _compile_query(query: str) -> tuple[str, list[Any]]:
    """``(predicate, params)`` over ``v.text``; an empty predicate when no group has a positive term."""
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
    clauses, params = [], []
    for group in groups:
        if not any(not negated for _, negated in group):
            continue
        clauses.append("(" + " AND ".join(
            ("v.text NOT LIKE ? ESCAPE '\\'" if negated else "v.text LIKE ? ESCAPE '\\'") for _, negated in group) + ")")
        params.extend(_like_term(term) for term, _ in group)
    return " OR ".join(clauses), params


def _row(row: sqlite3.Row) -> VoiceTranscriptRow:
    return VoiceTranscriptRow(
        id=row["id"], session_id=SessionId(row["session_id"]), call_id=row["call_id"],
        utterance_id=row["utterance_id"], seq=row["seq"], speaker=VoiceSpeaker(row["speaker"]), text=row["text"],
        delegation_id=row["delegation_id"], start_ms=row["start_ms"], end_ms=row["end_ms"], surface=row["surface"],
        client=row["client"], recorded_at=row["recorded_at"], updated_at=row["updated_at"],
        spoken_at=row["spoken_at"] if row["spoken_at"] is not None else row["recorded_at"])


def _write_one(conn: sqlite3.Connection, session_id: str, call: VoiceCall, item: VoiceUtterance, now: float) -> int:
    found = conn.execute(_ANCESTRY_MATCH_SQL, (session_id, call.call_id, item.utterance_id)).fetchone()
    if found is None:
        conn.execute(_INSERT_SQL, (
            session_id, call.call_id, item.utterance_id, item.seq, item.speaker.value, item.text, item.delegation_id,
            item.start_ms, item.end_ms, call.surface, call.client, now, now,
            item.spoken_at if item.spoken_at is not None else now))
        return 1
    delegation_id = item.delegation_id or found["delegation_id"]
    end_ms = item.end_ms if item.end_ms is not None else found["end_ms"]
    if (found["text"], found["delegation_id"], found["end_ms"], found["seq"]) == (
            item.text, delegation_id, end_ms, item.seq):
        return 0
    conn.execute(_UPDATE_SQL, (item.text, delegation_id, end_ms, item.seq, now, found["id"]))
    return 1


class SQLiteVoiceTranscriptRepository:
    """The voice-call record of the bound profile's ``state.db``."""

    def __init__(self, store: SQLiteStore) -> None:
        self._store = store

    def record(self, session_id: SessionId, call: VoiceCall, utterances: Sequence[VoiceUtterance]) -> int:
        holder = self._store.holder()
        now = time.time()

        def _do(conn: sqlite3.Connection) -> int:
            if conn.execute("SELECT 1 FROM sessions WHERE id = ?", (session_id,)).fetchone() is None:
                raise NotFound("session", str(session_id))
            return sum(_write_one(conn, session_id, call, item, now) for item in utterances)

        with translated():
            return holder._execute_write(_do)

    def read(self, session_ids: Sequence[SessionId], *, call_id: Optional[str] = None) -> tuple[VoiceTranscriptRow, ...]:
        if not session_ids:
            return ()
        marks = ",".join("?" * len(session_ids))
        call_clause, params = ("AND v.call_id = ?", [*session_ids, call_id]) if call_id else ("", [*session_ids])
        sql = (f"SELECT {', '.join('v.' + c for c in _COLUMNS.split(', '))} FROM voice_transcripts v "
               f"JOIN (SELECT call_id, MIN(id) AS first_id FROM voice_transcripts WHERE session_id IN ({marks}) "
               f"GROUP BY call_id) c ON c.call_id = v.call_id "
               f"WHERE v.session_id IN ({marks}) {call_clause} ORDER BY c.first_id, v.seq, v.id")
        with translated():
            rows = self._store.holder()._read_all(sql, [*session_ids, *params])
        return tuple(_row(r) for r in rows)

    def page(self, session_ids: Sequence[SessionId], *, limit: int,
             before: Optional[float] = None) -> tuple[VoiceTranscriptRow, ...]:
        if not session_ids or limit <= 0:
            return ()
        marks = ",".join("?" * len(session_ids))
        bound, params = (f"HAVING MIN({_SPOKEN_AT}) < ?", [float(before)]) if before is not None else ("", [])
        sql = (f"SELECT {', '.join('v.' + c for c in _COLUMNS.split(', '))} FROM voice_transcripts v "
               f"JOIN (SELECT call_id, MIN({_SPOKEN_AT}) AS began FROM voice_transcripts WHERE session_id IN ({marks}) "
               f"GROUP BY call_id {bound} ORDER BY began DESC LIMIT ?) c ON c.call_id = v.call_id "
               f"WHERE v.session_id IN ({marks}) ORDER BY c.began, v.call_id, v.seq, v.id")
        with translated():
            rows = self._store.holder()._read_all(sql, [*session_ids, *params, int(limit), *session_ids])
        return tuple(_row(r) for r in rows)

    def search(self, query: str, *, limit: int, session_ids: Optional[Sequence[SessionId]] = None,
               after_ts: Optional[float] = None, before_ts: Optional[float] = None) -> tuple[VoiceTranscriptRow, ...]:
        predicate, params = _compile_query(query)
        if not predicate or limit <= 0:
            return ()
        where = [f"({predicate})"]
        if session_ids is not None:
            where.append(f"v.session_id IN ({','.join('?' * len(session_ids)) or 'NULL'})")
            params.extend(session_ids)
        if after_ts is not None:
            where.append("v.recorded_at >= ?")
            params.append(float(after_ts))
        if before_ts is not None:
            where.append("v.recorded_at < ?")
            params.append(float(before_ts))
        sql = (f"SELECT {', '.join('v.' + c for c in _COLUMNS.split(', '))} FROM voice_transcripts v "
               f"WHERE {' AND '.join(where)} ORDER BY v.recorded_at DESC, v.id DESC LIMIT ?")
        with translated():
            rows = self._store.holder()._read_all(sql, [*params, int(limit)])
        return tuple(_row(r) for r in rows)


register_repository("voice_transcripts", SQLiteVoiceTranscriptRepository)
