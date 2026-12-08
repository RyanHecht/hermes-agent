"""``voice.transcript.record``: what was said on a live voice call, kept beside the session it ran in.

A live voice frontend (GPT-Live in the app, a third-party client on ``surface: voice-live``) answers
much of a call itself and hands only some requests to Hermes as turns; without this record everything
else was said only in the client's memory. The client sends each finished utterance (both speakers,
with the delegation it became or relayed); the owner writes it to the store's voice record
(``persistence.conversation.voice_transcripts``), never to the transcript, so the model context, the
chat display and the prompt cache are untouched and only recall and review read it.

The profile decides whether it keeps the record (``voice.store_live_transcript``, default on); off,
the call answers ``stored: false`` and writes nothing. ``voice.transcript.list`` reads the record back
for a client's timeline (display only). Text passes the same secret redaction as logs
and tool output when ``security.redact_secrets`` is on: a voice transcript is derived text, not words
the user typed.
"""
from __future__ import annotations

import asyncio
import time
from functools import partial
from pathlib import Path

from gateway.session_busy_controls import authorize
from gateway.session_persistence import authority_persistence
from gateway.session_stored_reads import _readable_target
from persistence.core.errors import AuthorityRefusal

_FIELDS = frozenset({'session_id', 'profile', 'call_id', 'surface', 'utterances'})
_UTTERANCE_FIELDS = frozenset({'id', 'seq', 'speaker', 'text', 'delegation_id', 'start_ms', 'end_ms', 'ago_ms'})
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
            or not (_ms(item.get('start_ms')) and _ms(item.get('end_ms')) and _ms(item.get('ago_ms'))))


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


def _spoken_at(received_at, ago_ms):
    """When the utterance began, on this owner's clock: the client says how long before it sent the
    batch (``ago_ms``), never its own wall time, so a phone's clock skew cannot misplace it."""
    return None if ago_ms is None else received_at - ago_ms / 1000


def _utterances(items, redact, received_at):
    from persistence.conversation.voice_transcripts import VoiceSpeaker, VoiceUtterance
    return [VoiceUtterance(
        utterance_id=item['id'], seq=item['seq'], speaker=VoiceSpeaker(item['speaker']), text=redact(item['text']),
        delegation_id=item.get('delegation_id'), start_ms=item.get('start_ms'), end_ms=item.get('end_ms'),
        spoken_at=_spoken_at(received_at, item.get('ago_ms')))
        for item in items if item['text'].strip()]


def _write(home, store, target, call, items, received_at):
    """Rows written, or ``None`` when the profile keeps no voice record. Off the owner loop: the config
    read, the redaction and the store write all run in the worker, under the served profile's scope (its
    config and its redaction policy, never the launch profile's)."""
    from agent.redact import redact_sensitive_text
    from gateway.run import _profile_runtime_scope
    with _profile_runtime_scope(home):
        if not _store_enabled():
            return None
        utterances = _utterances(items, redact_sensitive_text, received_at)
    return store.voice_transcripts.record(target, call, utterances) if utterances else 0


async def record(connection, ref, params):
    call_id, surface, items = _parse(params)
    authority = connection.authority
    if not ref.session_id or ref.session_id not in authority.sessions:
        raise AuthorityRefusal('not_found')
    authorize(connection, ref, params, 'session:submit')
    from gateway.session_ancillary import physical_target
    from gateway.session_runtime_workers import tracked_write
    from persistence.conversation.voice_transcripts import VoiceCall
    client = connection.client
    call = VoiceCall(call_id=call_id, surface=surface, client=client.get('name') if client else None)
    # A reset or compression moves the conversation onto a new physical session; the record follows it,
    # and the store finds an utterance first written before the move in the target's ancestry.
    target = physical_target(authority, ref)
    written = await tracked_write(authority, partial(
        _write, Path(authority.profile_id), authority_persistence(authority), target, call, items, time.time()))
    return {'stored': written is not None, 'written': written or 0}


_LIST_FIELDS = frozenset({'session_id', 'profile', 'limit', 'before'})
_MAX_LIST_CALLS = 50


def _list_params(params):
    limit, before = params.get('limit', 20), params.get('before')
    if (set(params) - _LIST_FIELDS or not isinstance(params.get('session_id'), str) or not params['session_id']
            or type(limit) is not int or not 1 <= limit <= _MAX_LIST_CALLS
            or not (before is None or (type(before) in (int, float) and before >= 0))):
        raise AuthorityRefusal('invalid_params')
    return limit, before


def _call(rows):
    first = rows[0]
    return {
        'call_id': first.call_id, 'surface': first.surface, **({'client': first.client} if first.client else {}),
        'began_at': min(row.spoken_at for row in rows), 'ended_at': max(row.spoken_at for row in rows),
        'utterances': [{
            'id': row.utterance_id, 'seq': row.seq, 'speaker': row.speaker.value, 'text': row.text,
            'spoken_at': row.spoken_at, **({'delegation_id': row.delegation_id} if row.delegation_id else {}),
        } for row in rows]}


def _page(store, target, limit, before):
    """One more call than asked tells whether an older page exists; it is dropped from this one."""
    rows = store.voice_transcripts.page(store.lineage.resume_lineage_ids(target), limit=limit + 1, before=before)
    calls: dict[str, list] = {}
    for row in rows:
        calls.setdefault(row.call_id, []).append(row)
    listed = [_call(call) for call in calls.values()]
    more = len(listed) > limit
    listed = listed[-limit:]
    return {'calls': listed, 'next_before': listed[0]['began_at'] if more else None}


async def list_calls(connection, ref, params):
    """``voice.transcript.list``: the session's recorded calls for a timeline, newest page first, each call
    whole and in order. A display read: nothing here reaches the model, the transcript or the prompt
    cache. Readable wherever ``session.transcript`` is (an ended chat included), across the
    conversation's compression lineage."""
    limit, before = _list_params(params)
    target = _readable_target(connection, ref, params)
    authority = connection.authority
    return await asyncio.to_thread(lambda: _page(authority_persistence(authority), target, limit, before))


def handlers(connection):
    return {'voice.transcript.record': partial(record, connection),
            'voice.transcript.list': partial(list_calls, connection)}
