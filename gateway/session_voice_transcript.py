"""``voice.transcript.record``: what was said on a live voice call, kept beside the session it ran in.

A live voice frontend (GPT-Live in the app, a third-party client on ``surface: voice-live``) answers
much of a call itself and hands only some requests to Hermes as turns; without this record everything
else was said only in the client's memory. The client sends each finished utterance (both speakers,
with the delegation it became or relayed); the owner writes it to the store's voice record
(``persistence.conversation.voice_transcripts``), never to the transcript, so the model context, the
chat display and the prompt cache are untouched and only recall and review read it.

The profile decides whether it keeps the record (``voice.store_live_transcript``, default on); off,
the call answers ``stored: false`` and writes nothing. Text passes the same secret redaction as logs
and tool output when ``security.redact_secrets`` is on: a voice transcript is derived text, not words
the user typed.
"""
from __future__ import annotations

from functools import partial
from pathlib import Path

from gateway.session_busy_controls import authorize
from persistence.core.errors import AuthorityRefusal

_FIELDS = frozenset({'session_id', 'profile', 'call_id', 'surface', 'utterances'})
_UTTERANCE_FIELDS = frozenset({'id', 'seq', 'speaker', 'text', 'delegation_id', 'start_ms', 'end_ms'})
_MAX_UTTERANCES = 200
_MAX_TEXT = 8000


def _bounded_str(value, limit, *, optional=False):
    if value is None and optional:
        return True
    return isinstance(value, str) and 0 < len(value) <= limit


def _ms(value):
    return value is None or (type(value) is int and value >= 0)


def _utterance_problem(item) -> bool:
    return bool(not isinstance(item, dict) or set(item) - _UTTERANCE_FIELDS
            or not _bounded_str(item.get('id'), 128) or type(item.get('seq')) is not int or item['seq'] < 0
            or item.get('speaker') not in {'user', 'assistant'}
            or not isinstance(item.get('text'), str) or len(item['text']) > _MAX_TEXT
            or not _bounded_str(item.get('delegation_id'), 256, optional=True)
            or not (_ms(item.get('start_ms')) and _ms(item.get('end_ms'))))


def _parse(params):
    from gateway.session_surface import SURFACES
    utterances = params.get('utterances')
    if (set(params) - _FIELDS or not _bounded_str(params.get('call_id'), 256)
            or params.get('surface') not in SURFACES or not isinstance(utterances, list)
            or len(utterances) > _MAX_UTTERANCES or any(_utterance_problem(item) for item in utterances)):
        raise AuthorityRefusal('invalid_params')
    return params['call_id'], params['surface'], utterances


def _store_enabled() -> bool:
    from hermes_cli.config import load_config
    voice = load_config().get('voice')
    return not isinstance(voice, dict) or voice.get('store_live_transcript', True) is not False


def _utterances(items, redact):
    from persistence.conversation.voice_transcripts import VoiceSpeaker, VoiceUtterance
    return [VoiceUtterance(
        utterance_id=item['id'], seq=item['seq'], speaker=VoiceSpeaker(item['speaker']), text=redact(item['text']),
        delegation_id=item.get('delegation_id'), start_ms=item.get('start_ms'), end_ms=item.get('end_ms'))
        for item in items if item['text'].strip()]


def _write(home, store, target, call, items):
    """Rows written, or ``None`` when the profile keeps no voice record. Off the owner loop: the config
    read, the redaction and the store write all run in the worker, under the served profile's scope (its
    config and its redaction policy, never the launch profile's)."""
    from agent.redact import redact_sensitive_text
    from gateway.run import _profile_runtime_scope
    with _profile_runtime_scope(home):
        if not _store_enabled():
            return None
        utterances = _utterances(items, redact_sensitive_text)
    return store.voice_transcripts.record(target, call, utterances) if utterances else 0


async def record(connection, ref, params):
    call_id, surface, items = _parse(params)
    authority = connection.authority
    if not ref.session_id or ref.session_id not in authority.sessions:
        raise AuthorityRefusal('not_found')
    authorize(connection, ref, params, 'session:submit')
    from gateway.session_ancillary import physical_target
    from gateway.session_persistence import authority_persistence
    from gateway.session_runtime_workers import tracked_write
    from persistence.conversation.voice_transcripts import VoiceCall
    client = connection.client
    call = VoiceCall(call_id=call_id, surface=surface, client=client.get('name') if client else None)
    # A reset or compression moves the conversation onto a new physical session; the record follows it,
    # and the store finds an utterance first written before the move in the target's ancestry.
    target = physical_target(authority, ref)
    written = await tracked_write(authority, partial(
        _write, Path(authority.profile_id), authority_persistence(authority), target, call, items))
    return {'stored': written is not None, 'written': written or 0}


def handlers(connection):
    return {'voice.transcript.record': partial(record, connection)}
