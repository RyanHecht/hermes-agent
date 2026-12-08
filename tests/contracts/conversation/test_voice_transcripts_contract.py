"""Contract cases for ``VoiceTranscriptRepository``: the voice-call record beside a conversation.

Every case runs against every registered backend.
"""

from __future__ import annotations

import pytest

from persistence import NotFound, SessionId
from persistence.conversation.messages import NewMessage
from persistence.conversation.sessions import END_REASON_COMPRESSION, NewSession
from persistence.conversation.voice_transcripts import (
    VoiceCall, VoiceSpeaker, VoiceTranscriptRepository, VoiceUtterance,
)

CALL = VoiceCall(call_id="sess_call_1", surface="voice-live", client="webapp")
USER, ASSISTANT = VoiceSpeaker.USER, VoiceSpeaker.ASSISTANT


def _create(store, session_id: str, **fields) -> SessionId:
    sid = SessionId(session_id)
    store.sessions.create(NewSession(session_id=sid, source="desktop", **fields))
    return sid


def _said(utterance_id, seq, speaker, text, **extra):
    return VoiceUtterance(utterance_id=utterance_id, seq=seq, speaker=speaker, text=text, **extra)


def test_repository_satisfies_protocol(backend, scope_a):
    assert isinstance(backend.open(scope_a).voice_transcripts, VoiceTranscriptRepository)


def test_a_call_reads_back_in_order_with_who_answered(backend, scope_a):
    store = backend.open(scope_a)
    sid = _create(store, "S")
    written = store.voice_transcripts.record(sid, CALL, [
        _said("u1", 1, USER, "hi there"),
        _said("a1", 2, ASSISTANT, "Hello! How can I help?"),
        _said("u2", 3, USER, "check the build", delegation_id="del_1"),
        _said("a2", 4, ASSISTANT, "The build is green.", delegation_id="del_1"),
    ])
    assert written == 4
    rows = store.voice_transcripts.read([sid])
    # CONTRACT: rows read back in seq order, every field as written, and an utterance without a
    # delegation is one the voice model handled itself.
    assert [(r.utterance_id, r.speaker, r.text, r.answered_by) for r in rows] == [
        ("u1", USER, "hi there", "voice"), ("a1", ASSISTANT, "Hello! How can I help?", "voice"),
        ("u2", USER, "check the build", "hermes"), ("a2", ASSISTANT, "The build is green.", "hermes")]
    assert {(r.call_id, r.surface, r.client, r.session_id) for r in rows} == {("sess_call_1", "voice-live", "webapp", sid)}


def test_a_resent_utterance_updates_its_row_and_keeps_its_delegation(backend, scope_a):
    store = backend.open(scope_a)
    sid = _create(store, "S")
    store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "check the", delegation_id="del_1")])
    # CONTRACT: an identical re-send writes nothing.
    assert store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "check the", delegation_id="del_1")]) == 0
    # CONTRACT: a re-send updates the one row (newest text), and a write without a delegation never clears one.
    assert store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "check the build", end_ms=900)]) == 1
    (row,) = store.voice_transcripts.read([sid])
    assert (row.text, row.delegation_id, row.end_ms) == ("check the build", "del_1", 900)


def test_an_utterance_written_before_compaction_is_the_same_utterance_after_it(backend, scope_a):
    store = backend.open(scope_a)
    parent = _create(store, "P")
    store.voice_transcripts.record(parent, CALL, [_said("u1", 1, USER, "first words")])
    store.sessions.end(parent, END_REASON_COMPRESSION)
    child = _create(store, "C", parent_session_id=parent)
    # CONTRACT: the final flush re-sends u1 to the continuation; the parent's row is updated, not duplicated.
    store.voice_transcripts.record(child, CALL, [_said("u1", 1, USER, "first words, all of them"),
                                                 _said("a1", 2, ASSISTANT, "Got it.")])
    rows = store.voice_transcripts.read([parent, child])
    assert [(r.utterance_id, r.session_id, r.text) for r in rows] == [
        ("u1", parent, "first words, all of them"), ("a1", child, "Got it.")]


def test_another_session_with_the_same_call_id_keeps_its_own_rows(backend, scope_a):
    store = backend.open(scope_a)
    one, two = _create(store, "A"), _create(store, "B")
    store.voice_transcripts.record(one, CALL, [_said("u1", 1, USER, "in A")])
    store.voice_transcripts.record(two, CALL, [_said("u1", 1, USER, "in B")])
    # CONTRACT: identity is scoped to the compression lineage, never global.
    assert [r.text for r in store.voice_transcripts.read([one])] == ["in A"]
    assert [r.text for r in store.voice_transcripts.read([two])] == ["in B"]


def test_unknown_session_is_not_found_and_writes_nothing(backend, scope_a):
    store = backend.open(scope_a)
    with pytest.raises(NotFound):
        store.voice_transcripts.record(SessionId("missing"), CALL, [_said("u1", 1, USER, "hello")])
    assert store.voice_transcripts.search("hello", limit=5) == ()


def test_the_record_never_reaches_the_transcript(backend, scope_a):
    store = backend.open(scope_a)
    sid = _create(store, "S")
    store.messages.append(sid, NewMessage(role="user", content="typed words"))
    store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "spoken words")])
    # CONTRACT: no transcript read returns a voice row; the conversation is exactly what was typed.
    assert [m.content for m in store.messages.read_transcript(sid)] == ["typed words"]


def test_search_matches_terms_newest_first_and_scopes(backend, scope_a):
    store = backend.open(scope_a)
    one, two = _create(store, "A"), _create(store, "B")
    store.voice_transcripts.record(one, CALL, [_said("u1", 1, USER, "Remind me about the Dentist on Friday")])
    store.voice_transcripts.record(two, VoiceCall("other", "voice-live"), [_said("u1", 1, USER, "dentist moved to Monday")])
    search = store.voice_transcripts.search
    # CONTRACT: terms are ANDed, case-insensitive substrings; newest first.
    assert [r.session_id for r in search("dentist", limit=5)] == [two, one]
    assert [r.session_id for r in search("dentist friday", limit=5)] == [one]
    # CONTRACT: OR groups, NOT, quotes and prefix stars as session search accepts them.
    assert {r.session_id for r in search("friday OR monday", limit=5)} == {one, two}
    assert [r.session_id for r in search('"dentist" NOT monday', limit=5)] == [one]
    assert [r.session_id for r in search("dent*", limit=1)] == [two]
    assert [r.session_id for r in search("dentist", limit=5, session_ids=[one])] == [one]
    # CONTRACT: a query with no positive term, or wildcard characters, matches only literally.
    assert search("NOT dentist", limit=5) == ()
    assert search("%", limit=5) == ()


def test_rows_go_with_their_session(backend, scope_a):
    store = backend.open(scope_a)
    sid = _create(store, "S")
    store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "forget me")])
    store.sessions.delete(sid, media_root="/contract-media")
    # CONTRACT: deleting the session deletes its voice record.
    assert store.voice_transcripts.read([sid]) == ()
    assert store.voice_transcripts.search("forget", limit=5) == ()


def test_an_utterance_keeps_when_it_was_said_across_re_sends(backend, scope_a):
    store = backend.open(scope_a)
    sid = _create(store, "S")
    store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "hello", spoken_at=1000.0),
                                               _said("a1", 2, ASSISTANT, "hi")])
    store.voice_transcripts.record(sid, CALL, [_said("u1", 1, USER, "hello there", spoken_at=5000.0)])
    by_id = {r.utterance_id: r for r in store.voice_transcripts.read([sid])}
    # CONTRACT: the first write's time stands (a re-send never moves a line); without one it is when
    # the store first kept it.
    assert by_id["u1"].spoken_at == 1000.0
    assert by_id["a1"].spoken_at == by_id["a1"].recorded_at


def test_a_timeline_page_is_whole_calls_newest_first(backend, scope_a):
    store = backend.open(scope_a)
    parent = _create(store, "P")
    calls = [VoiceCall(f"call_{n}", "voice-live") for n in range(3)]
    for n, call in enumerate(calls):
        store.voice_transcripts.record(parent, call, [
            _said("u1", 1, USER, f"call {n} asks", spoken_at=100.0 * (n + 1)),
            _said("a1", 2, ASSISTANT, f"call {n} answers", spoken_at=100.0 * (n + 1) + 5)])
    store.sessions.end(parent, END_REASON_COMPRESSION)
    child = _create(store, "C", parent_session_id=parent)
    store.voice_transcripts.record(child, calls[2], [_said("u2", 3, USER, "call 2, after compaction", spoken_at=310.0)])
    page = store.voice_transcripts.page([parent, child], limit=2)
    # CONTRACT: the newest `limit` calls, oldest of them first, each whole (across a compaction) and in seq order.
    assert [(r.call_id, r.utterance_id) for r in page] == [
        ("call_1", "u1"), ("call_1", "a1"), ("call_2", "u1"), ("call_2", "a1"), ("call_2", "u2")]
    # CONTRACT: `before` (a call's first line) pages to strictly older calls.
    assert [r.call_id for r in store.voice_transcripts.page([parent, child], limit=2, before=200.0)] == [
        "call_0", "call_0"]
    assert store.voice_transcripts.page([parent, child], limit=2, before=100.0) == ()
    assert store.voice_transcripts.page([], limit=2) == ()


def test_a_chat_holding_only_a_voice_call_is_a_conversation_not_an_empty_row(backend, scope_a):
    store = backend.open(scope_a)
    voiced, empty = _create(store, "V"), _create(store, "E")
    store.voice_transcripts.record(voiced, CALL, [_said("u1", 1, USER, "what's the weather"),
                                                  _said("a1", 2, ASSISTANT, "Sunny, 20 degrees.")])
    for sid in (voiced, empty):
        store.sessions.end(sid, "user_exit")
    # CONTRACT: a call the voice answered alone (no delegation, so no message) keeps its chat listed and
    # spared by the empty-row sweeps, which would otherwise delete the record with it.
    assert not store.sessions.is_empty_candidate(voiced)
    assert store.sessions.is_empty_candidate(empty)
    listed = {entry.session.session_id for entry in store.sessions.search_sessions(skip_launch_stubs=True)}
    assert voiced in listed and empty not in listed
    assert store.sessions.delete_empty(media_root="/contract-media") == (empty,)
    assert [r.utterance_id for r in store.voice_transcripts.read([voiced])] == ["u1", "a1"]
