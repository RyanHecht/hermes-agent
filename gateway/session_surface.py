"""Per-turn client surface (floating HUD, live voice) carried through canonical admission.

A surface is a fact about ONE turn, never about the session: the same session alternates
between the app window, the HUD and a spoken delegation. It is committed with the admission
row and reaches the model as a note on the user message (api_content sidecar), so the
persisted user row stays the words the user typed and the frozen system prefix is untouched.

``screen`` is the client's word on a spoken turn: ``True`` when the Hermes chat is in the user's
view and the client shows the part of the reply after ``SCREEN_MARKER`` instead of speaking it,
``False`` when the user only hears the answer. Absent means the client does not say, and the turn
reaches the model exactly as before. On a typed turn it changes nothing (a typed turn has a screen).

``client`` is the label the submitting connection announced (``client.capabilities``), stamped by
the owner, never sent on ``prompt.submit``. It grants nothing, and no route or permission reads it.
One note does: a turn from a client of kind ``mobile`` tells the model so, because the session's
platform hint describes the app that created it and a phone may not render what that app does.
Any other client-only commit reaches the model exactly as no surface does.
"""
from contextlib import contextmanager
from contextvars import ContextVar

from gateway.session_client import client_problem, normalized_client
from persistence.core.errors import AuthorityRefusal

SURFACES = frozenset({'hud', 'voice-live'})
_VOICE_CONTEXT_LIMIT = 6000
_SUBMIT_FIELDS = ('surface', 'voice_context', 'interrupted', 'voice_turn', 'screen')
# The line a spoken reply puts between what is said and what is only shown (a Markdown comment,
# so a client that renders the reply shows nothing for it).
SCREEN_MARKER = '[//]: # (screen)'
_surface_turn = ContextVar('surface_turn', default=None)


def submit_surface_fields(params):
    """The raw per-turn surface fields of a ``prompt.submit`` request, forwarded to admission."""
    return {key: params[key] for key in _SUBMIT_FIELDS if key in params}


def admit_surface(params):
    """Wire ``surface`` / ``voice_context`` / ``interrupted`` / ``voice_turn`` / ``screen`` and the
    owner-stamped ``client`` -> committed ``surface_v1`` (``{}`` when absent). ``voice_turn`` marks a
    spoken voice-mode turn: it runs on ``auxiliary.voice_chat``. ``screen`` is kept as sent, ``False``
    included: it is the client saying no screen is in view, not the absence of a word."""
    surface, context, interrupted, voice_turn, screen = (params.get(key) for key in _SUBMIT_FIELDS)
    client = params.get('client')
    if surface is not None and surface not in SURFACES:
        raise AuthorityRefusal('invalid_params')
    # The spoken transcript only makes sense for a live-voice delegation; anywhere else it is
    # a client smuggling model input past the persisted row.
    if context is not None and (surface != 'voice-live' or not isinstance(context, str)):
        raise AuthorityRefusal('invalid_params')
    if any(flag is not None and type(flag) is not bool for flag in (interrupted, voice_turn, screen)):
        raise AuthorityRefusal('invalid_params')
    if client is not None and client_problem(client) is not None:
        raise AuthorityRefusal('invalid_params')
    committed = {}
    if surface:
        committed['surface'] = surface
    if context:
        committed['voice_context'] = context[:_VOICE_CONTEXT_LIMIT]
    if interrupted:
        committed['interrupted'] = True
    if voice_turn:
        committed['voice_turn'] = True
    if screen is not None:
        committed['screen'] = screen
    if client is not None:
        committed['client'] = normalized_client(client)
    return {'surface_v1': committed} if committed else {}


def restore_surface(committed):
    """A committed ``surface_v1`` arriving across a process boundary (managed worker), re-checked by
    the admission validator: only an object admission itself could have committed is accepted."""
    if (not isinstance(committed, dict) or not committed or set(committed) - {*_SUBMIT_FIELDS, 'client'}
            or admit_surface(committed).get('surface_v1', {}) != committed):
        raise AuthorityRefusal('invalid_params')
    return committed


def _hud_note(committed, valid_tool_names):
    from agent.prompt_builder import hud_surface_note
    return hud_surface_note(valid_tool_names)


def _voice_live_note(committed, valid_tool_names):
    from speech.voice.live import voice_live_turn_note
    return voice_live_turn_note(committed.get('voice_context') or '')


_SURFACE_NOTES = {'hud': _hud_note, 'voice-live': _voice_live_note}

SCREEN_SHOWN_NOTE = (
    "[Note: the user can see the Hermes chat while they talk. Only the part of your reply before a "
    f"line reading exactly {SCREEN_MARKER} is spoken; everything after that line is shown on the "
    "screen and never read aloud. Put the spoken answer first. Then, only when it helps, add that "
    "line and below it what is better seen than heard: links, lists, tables, code, MEDIA: files. The "
    "plain-speech rules apply to the spoken part only, and it may say that the details are on screen.]"
)
SCREEN_HIDDEN_NOTE = (
    "[Note: no screen is in view: the user only hears your reply. Say everything that matters in it; "
    "do not point to links, tables or anything shown on a screen, and do not use tools that only draw "
    "on a screen. If the details are better read than heard, offer to put them in the chat for later.]"
)


def _spoken(committed):
    return committed.get('surface') == 'voice-live' or bool(committed.get('voice_turn'))


def _screen_note(committed):
    """The spoken turn's screen contract, ``""`` when the turn is typed or the client did not say."""
    if not _spoken(committed) or 'screen' not in committed:
        return ''
    return SCREEN_SHOWN_NOTE if committed['screen'] else SCREEN_HIDDEN_NOTE


def _client_note(committed):
    """Which phone app sent the turn: the session's platform hint names the app that created it."""
    client = committed.get('client') or {}
    if client.get('kind') != 'mobile':
        return ''
    label = ' '.join(part for part in (client.get('name'), client.get('version')) if part)
    return (f"[Note: this message was sent from {label}, a phone app. It may not render what the "
            "desktop app does, such as ::preview widgets.]")


def surface_note(committed, valid_tool_names=None):
    """The model-bound note for a committed surface (``""`` for the plain app window): barge-in
    first, then the HUD read-the-window-below prior or the spoken-delegation contract, then the
    spoken turn's screen contract and the phone-app line."""
    notes = []
    if committed.get('interrupted'):
        from speech.synthesis.streaming import SPEECH_INTERRUPTED_NOTE
        notes.append(SPEECH_INTERRUPTED_NOTE)
    render = _SURFACE_NOTES.get(committed.get('surface'))
    if render is not None:
        notes.append(render(committed, valid_tool_names))
    notes.extend((_screen_note(committed), _client_note(committed)))
    return '\n\n'.join(note for note in notes if note)


@contextmanager
def surface_turn_scope(committed):
    token = _surface_turn.set(committed)
    try:
        yield
    finally:
        _surface_turn.reset(token)


def surface_voice_turn():
    """Whether the executing admission is a spoken voice turn (``auxiliary.voice_chat`` route)."""
    return bool((_surface_turn.get() or {}).get('voice_turn'))


def surface_turn_facts():
    """The executing admission's surface as plugin-facing facts: ``surface`` (``"hud"``,
    ``"voice-live"`` or ``None``), ``voice`` (a spoken turn) and ``screen`` (``True`` / ``False`` as
    the client said, ``None`` when it did not). All empty outside an admission that committed one."""
    committed = _surface_turn.get() or {}
    return {'surface': committed.get('surface'), 'voice': _spoken(committed), 'screen': committed.get('screen')}


def surface_turn_client():
    """A copy of the client label the executing admission was stamped with, or ``None``."""
    client = (_surface_turn.get() or {}).get('client')
    return dict(client) if client is not None else None


def surface_turn_note(agent):
    """The executing admission's surface note, gated on the tools this agent actually has."""
    committed = _surface_turn.get()
    if not committed:
        return ''
    return surface_note(committed, getattr(agent, 'valid_tool_names', None))


def arm_surface_turn(agent, notes=(), voice_turn=False):
    """Project the executing admission's surface onto the agent's one-turn inputs, the same way in
    process and in a managed worker: the ``auxiliary.voice_chat`` marker and the must-deliver notes
    that ride the current user message (never the system prompt). Assigned unconditionally so a
    reused agent never replays a stale note or route."""
    agent._voice_turn_pending = bool(voice_turn) or surface_voice_turn()
    agent._gateway_turn_context_notes = '\n\n'.join(
        note for note in (*notes, surface_turn_note(agent)) if note)
