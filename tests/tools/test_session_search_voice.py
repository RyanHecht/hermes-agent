"""Recall sees the whole live voice call: utterances the voice model handled itself are in no transcript,
so discovery and search-in-session return them as ``voice_matches``, marked by who answered."""

import json

import pytest

from persistence.conversation.voice_transcripts import VoiceCall, VoiceSpeaker, VoiceUtterance
from tests.fixtures.storage_seed import seed_messages, seed_session
from tests.gateway.fixtures.storage_handles import storage_handle
from tools.session_search_tool import session_search

SECRET = "ghp_" + "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456"


def _search(db, **kwargs):
    return json.loads(session_search(db=db, persistence=db, **kwargs))


def _said(uid, seq, speaker, text, delegation_id=None):
    return VoiceUtterance(utterance_id=uid, seq=seq, speaker=VoiceSpeaker(speaker), text=text,
                          delegation_id=delegation_id)


@pytest.fixture
def db(tmp_path):
    db = storage_handle(tmp_path)
    seed_session(db, "s_voice", "desktop")
    # The delegated turn is the only thing in the transcript.
    seed_messages(db, "s_voice", {"role": "user", "content": "check the build"},
                  {"role": "assistant", "content": "The build is green."})
    db.voice_transcripts.record("s_voice", VoiceCall("sess_live_1", "voice-live", "hermes-desktop"), [
        _said("u1", 1, "user", "what was the name of that gelato place in Lisbon"),
        _said("a1", 2, "assistant", "You mentioned Santini, near Chiado."),
        _said("u2", 3, "user", "check the build", "del_1"),
        _said("a2", 4, "assistant", "Hermes says the build is green.", "del_1"),
        _said("u3", 5, "user", f"my token is {SECRET} gelato"),
    ])
    seed_session(db, "s_other", "cli")
    seed_messages(db, "s_other", {"role": "user", "content": "unrelated"})
    return db


def test_discovery_finds_what_the_voice_answered_itself(db):
    out = _search(db, query="santini")
    # Nothing in any transcript says it; the voice record does.
    assert out["results"] == []
    [match] = out["voice_matches"]
    assert (match["session_id"], match["call_id"], match["utterances"], match["delegated"]) == (
        "s_voice", "sess_live_1", 5, 1)
    hit = next(u for u in match["around"] if u.get("match"))
    assert (hit["speaker"], hit["answered_by"]) == ("assistant", "voice")
    assert "voice_matches" in out["message"]


def test_one_match_per_call_and_delegated_utterances_say_so(db):
    out = _search(db, query="build")
    # The delegated turn is also an ordinary transcript hit.
    assert [r["session_id"] for r in out["results"]] == ["s_voice"]
    [match] = out["voice_matches"]
    assert {(u["speaker"], u["answered_by"], u.get("delegation_id")) for u in match["around"] if "build" in u["text"]} >= {
        ("user", "hermes", "del_1"), ("assistant", "hermes", "del_1")}


def test_search_in_session_scopes_voice_matches_to_its_lineage(db):
    assert _search(db, query="gelato", session_id="s_other").get("voice_matches") is None
    out = _search(db, query="gelato", session_id="s_voice")
    assert [m["session_id"] for m in out["voice_matches"]] == ["s_voice"]


def test_voice_matches_are_scrubbed_like_every_derived_snippet(db, monkeypatch):
    from agent import redact
    monkeypatch.setattr(redact, "_redact_enabled", lambda: False)  # the user's opt-out does not reach recall
    out = _search(db, query="gelato")
    assert out["voice_matches"] and SECRET not in json.dumps(out["voice_matches"])
