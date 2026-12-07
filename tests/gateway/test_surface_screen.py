"""A spoken turn's ``screen`` and a phone client reach the model as per-turn notes and plugins as facts.

Driven through the native socket's real dispatch (hello, ``session.resume``, ``prompt.submit``); the
admission row, the model-bound note and ``plugin_session.turn_surface()`` are read back from the turn.
"""
from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

from tests.fixtures.storage_seed import seed_session

PHONE = {'name': 'kyllene', 'version': '1.4.0', 'kind': 'mobile'}


def _peer():
    from tui_gateway.ws import WSTransport

    class Peer(WSTransport):
        def write(self, obj):
            self.frames.append(obj)
            return True

    peer = Peer(object(), asyncio.get_running_loop(), auth_identity={})
    peer.frames = []
    return peer


async def _authority(home, monkeypatch, answer):
    from gateway.config import GatewayConfig, Platform
    from gateway.session import SessionSource, SessionStore
    from gateway.session_authority import LiveSession, initialize_session_authority

    home.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv('HERMES_HOME', str(home))
    store = SessionStore(home / 'sessions', GatewayConfig())
    runner = SimpleNamespace(_session_db=store.persistence, session_store=store, _draining=False,
                             _handle_message=answer, _adapter_for_source=lambda source: None)
    authority = await initialize_session_authority(runner, profile_id=str(home), instance_id='owner')
    seed_session(authority.persistence, 's', 'telegram')
    authority.sessions['s'] = LiveSession(SessionSource(platform=Platform.TELEGRAM, chat_id='c'), 's')
    return authority


class _Client:
    def __init__(self, authority):
        from gateway.session_controls import AuthorityConnection
        self.transport = _peer()
        self.connection = AuthorityConnection(authority, self.transport, {'user_id': 'owner'})
        self._rid = 0

    async def call(self, method, **params):
        from tui_gateway.ws import _dispatch_request
        self._rid += 1
        return await _dispatch_request(self.connection, {'jsonrpc': '2.0', 'id': self._rid, 'method': method,
                                                         'params': params}, method, self.transport)


def _recorder(seen):
    from gateway.session_surface import surface_turn_note
    from hermes_cli.plugin_session import turn_surface

    async def answer(event):
        seen[event.text] = (surface_turn_note(SimpleNamespace(valid_tool_names=set())), turn_surface())
        return 'ok'
    return answer


async def _submit_all(authority, turns, hello=None):
    client = _Client(authority)
    replies = {}
    try:
        if hello is not None:
            await client.call('client.capabilities', client=hello)
        await client.call('session.resume', session_id='s')
        for request_id, extra in turns:
            replies[request_id] = await client.call(
                'prompt.submit', session_id='s', submission_id=request_id, text=request_id, **extra)
            if 'result' in replies[request_id]:
                await authority.sessions['s'].task
    finally:
        await client.connection.close()
    return replies, {row.request_id: row.payload
                     for row in authority.persistence.admissions.list(session_id='s', pending_only=False)}


@pytest.mark.asyncio
async def test_a_spoken_turn_s_screen_reaches_the_model_and_plugins_and_a_typed_turn_is_unchanged(
        tmp_path, monkeypatch):
    from gateway.session_surface import SCREEN_HIDDEN_NOTE, SCREEN_MARKER, SCREEN_SHOWN_NOTE
    from speech.voice.live import VOICE_LIVE_TURN_NOTE

    seen = {}
    authority = await _authority(tmp_path / 'home', monkeypatch, _recorder(seen))
    live = {'surface': 'voice-live', 'voice_context': 'User: the train times'}
    replies, rows = await _submit_all(authority, [
        ('shown', {**live, 'screen': True}),
        ('heard', {**live, 'screen': False}),
        ('unsaid', live),
        ('chained', {'voice_turn': True, 'screen': False}),
        ('typed', {'screen': True}),
        ('bad', {**live, 'screen': 'yes'}),
    ])

    assert rows['shown']['surface_v1'] == {**live, 'screen': True}
    assert rows['heard']['surface_v1'] == {**live, 'screen': False}, 'False is the client saying no screen'
    assert rows['unsaid']['surface_v1'] == live
    assert 'error' in replies['bad'] and 'bad' not in rows

    shown, shown_facts = seen['shown']
    assert shown.startswith(VOICE_LIVE_TURN_NOTE) and shown.endswith(SCREEN_SHOWN_NOTE)
    assert SCREEN_MARKER in shown
    assert seen['heard'][0].endswith(SCREEN_HIDDEN_NOTE)
    assert SCREEN_SHOWN_NOTE not in seen['unsaid'][0] and SCREEN_HIDDEN_NOTE not in seen['unsaid'][0]
    assert seen['chained'][0] == SCREEN_HIDDEN_NOTE
    assert seen['typed'][0] == '', 'a typed turn has a screen: nothing to tell the model'

    assert shown_facts == {'surface': 'voice-live', 'voice': True, 'screen': True}
    assert seen['heard'][1] == {'surface': 'voice-live', 'voice': True, 'screen': False}
    assert seen['unsaid'][1] == {'surface': 'voice-live', 'voice': True, 'screen': None}
    assert seen['typed'][1] == {'surface': None, 'voice': False, 'screen': True}


@pytest.mark.asyncio
async def test_a_phone_client_s_turn_tells_the_model_which_app_sent_it(tmp_path, monkeypatch):
    seen = {}
    authority = await _authority(tmp_path / 'home', monkeypatch, _recorder(seen))
    _, rows = await _submit_all(authority, [('typed', {})], hello=PHONE)

    assert rows['typed']['surface_v1'] == {'client': PHONE}
    note, facts = seen['typed']
    assert note.startswith('[Note: this message was sent from kyllene 1.4.0, a phone app.')
    assert facts == {'surface': None, 'voice': False, 'screen': None}


def test_outside_a_turn_the_plugin_facts_are_empty():
    from hermes_cli.plugin_session import turn_surface
    assert turn_surface() == {'surface': None, 'voice': False, 'screen': None}
