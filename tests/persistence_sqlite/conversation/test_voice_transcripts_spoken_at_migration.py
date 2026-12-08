"""A ``voice_transcripts`` table from before ``spoken_at`` (the record's first release) gains the column on
open, keeps its rows, places them at ``recorded_at``, and takes new writes; reopening changes nothing."""

from __future__ import annotations

import sqlite3

from persistence import SessionId
from persistence.conversation.sessions import NewSession
from persistence.conversation.voice_transcripts import VoiceCall, VoiceSpeaker, VoiceUtterance
from persistence.sqlite import SQLiteBackend
from persistence.sqlite._holder import StoreHolder
from tests.persistence_sqlite.conftest import profile_home, store_for

# The table exactly as the record's first version created it.
_FIRST_VERSION_DDL = """CREATE TABLE voice_transcripts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    call_id TEXT NOT NULL, utterance_id TEXT NOT NULL, seq INTEGER NOT NULL,
    speaker TEXT NOT NULL CHECK (speaker IN ('user','assistant')), text TEXT NOT NULL, delegation_id TEXT,
    start_ms INTEGER, end_ms INTEGER, surface TEXT NOT NULL, client TEXT,
    recorded_at REAL NOT NULL, updated_at REAL NOT NULL,
    UNIQUE (session_id, call_id, utterance_id))"""


def _columns(path):
    conn = sqlite3.connect(path)
    try:
        return [row[1] for row in conn.execute("PRAGMA table_info('voice_transcripts')")]
    finally:
        conn.close()


def test_a_first_version_table_gains_spoken_at_and_keeps_its_rows(scope_a):
    profile_home(scope_a.name)
    path = store_for(scope_a)
    backend = SQLiteBackend({scope_a.hermes_home_key: path})
    backend.open(scope_a).sessions.create(NewSession(session_id=SessionId("S"), source="desktop"))
    backend.close()

    conn = sqlite3.connect(path)
    try:
        conn.execute("DROP TABLE voice_transcripts")
        conn.execute(_FIRST_VERSION_DDL)
        conn.execute("INSERT INTO voice_transcripts (session_id, call_id, utterance_id, seq, speaker, text, surface, "
                     "recorded_at, updated_at) VALUES ('S', 'c1', 'u1', 1, 'user', 'said before', 'voice-live', 500, 500)")
        conn.commit()
    finally:
        conn.close()
    assert "spoken_at" not in _columns(path)

    # Opened twice: the reconciler adds the column once, and a second open is a no-op.
    for _ in range(2):
        StoreHolder(path).close()
        assert _columns(path).count("spoken_at") == 1

    backend = SQLiteBackend({scope_a.hermes_home_key: path})
    try:
        record = backend.open(scope_a).voice_transcripts
        record.record(SessionId("S"), VoiceCall("c2", "voice-live"),
                      [VoiceUtterance("u1", 1, VoiceSpeaker.USER, "said after", spoken_at=900.0)])
        rows = {row.call_id: row for row in record.read([SessionId("S")])}
        assert (rows["c1"].text, rows["c1"].spoken_at) == ("said before", 500.0)
        assert rows["c2"].spoken_at == 900.0
        assert [row.call_id for row in record.page([SessionId("S")], limit=5)] == ["c1", "c2"]
        assert [row.call_id for row in record.page([SessionId("S")], limit=5, before=900.0)] == ["c1"]
    finally:
        backend.close()
