"""What was said on a live voice call, kept beside the conversation it happened in.

A live voice frontend (GPT-Live in the app, a third-party client on ``surface: voice-live``) answers most
of what the user says itself and hands only some requests to Hermes as turns. The turns are the
transcript; everything else was said only in the call. This record keeps every utterance of the call,
both speakers, so recall (``session_search``) and review can see the whole conversation and tell an
answer the voice model gave itself from one Hermes gave.

It is a RECORD, never the transcript: no read of the transcript, the display or the model context
returns its rows, and writing one never touches the conversation's rows, revision or prompt cache. Rows
belong to the physical session they were written to and go when it is deleted.

Identity: an utterance is ``(call_id, utterance_id)``, unique in the session's compression lineage, so a
client re-sending an utterance (a retry, a final flush, a later annotation) updates the one row, even
after compaction moved the conversation to a continuation. ``text`` and ``end_ms`` take the newest
value; ``delegation_id``, once set, is never cleared by a write without one.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from enum import Enum
from typing import Optional, Protocol, runtime_checkable

from persistence import SessionId

__all__ = [
    "VoiceCall",
    "VoiceSpeaker",
    "VoiceTranscriptRepository",
    "VoiceTranscriptRow",
    "VoiceUtterance",
]


class VoiceSpeaker(Enum):
    USER = "user"
    ASSISTANT = "assistant"


@dataclass(frozen=True, slots=True)
class VoiceCall:
    """The call an utterance belongs to: the client's id for it (GPT-Live's session id), the surface it
    ran on, and the label the submitting connection announced (attribution only)."""

    call_id: str
    surface: str
    client: Optional[str] = None


@dataclass(frozen=True, slots=True)
class VoiceUtterance:
    """One finished utterance as the client sends it: ``seq`` orders it in its call; ``delegation_id``
    names the Hermes turn it became (a user utterance) or relayed (an assistant utterance).
    ``spoken_at`` is when it began, on the store's clock (epoch seconds; the owner derives it from the
    client's "how long ago"), so a timeline can place it among the conversation's messages."""

    utterance_id: str
    seq: int
    speaker: VoiceSpeaker
    text: str
    delegation_id: Optional[str] = None
    start_ms: Optional[int] = None
    end_ms: Optional[int] = None
    spoken_at: Optional[float] = None


@dataclass(frozen=True, slots=True)
class VoiceTranscriptRow:
    """One stored utterance. ``spoken_at`` is when it began (the first write's, or ``recorded_at`` when the
    client never said); a re-send never moves it."""

    id: int
    session_id: SessionId
    call_id: str
    utterance_id: str
    seq: int
    speaker: VoiceSpeaker
    text: str
    delegation_id: Optional[str]
    start_ms: Optional[int]
    end_ms: Optional[int]
    surface: str
    client: Optional[str]
    recorded_at: float
    updated_at: float
    spoken_at: float

    @property
    def answered_by(self) -> str:
        """``hermes`` when this utterance became or relayed a Hermes turn, else ``voice``: the voice
        model heard or said it on its own."""
        return "hermes" if self.delegation_id else "voice"


@runtime_checkable
class VoiceTranscriptRepository(Protocol):
    """The voice-call record of one profile's store; see the module docstring."""

    def record(self, session_id: SessionId, call: VoiceCall, utterances: Sequence[VoiceUtterance]) -> int:
        """Write ``utterances`` of ``call`` to ``session_id`` in one transaction: each is inserted, or updated
        in place when its ``(call_id, utterance_id)`` is already stored in the session's compression
        lineage. Returns how many rows were inserted or changed (a re-send of identical rows answers 0).
        An unknown session is ``NotFound``; a read-only assembly refuses with a typed store error."""
        ...

    def read(self, session_ids: Sequence[SessionId], *, call_id: Optional[str] = None) -> tuple[VoiceTranscriptRow, ...]:
        """The rows of ``session_ids`` (of one call when ``call_id`` is given), in call order then ``seq``;
        calls are ordered by their first row."""
        ...

    def page(self, session_ids: Sequence[SessionId], *, limit: int,
             before: Optional[float] = None) -> tuple[VoiceTranscriptRow, ...]:
        """A timeline page: the whole calls of ``session_ids`` that began before ``before`` (``spoken_at`` of
        a call's first utterance; ``None``: from the newest), newest call first, at most ``limit`` calls.
        Rows come in call order (oldest call first) then ``seq``, like ``read``; a call is never split
        across pages."""
        ...

    def search(self, query: str, *, limit: int, session_ids: Optional[Sequence[SessionId]] = None,
               after_ts: Optional[float] = None, before_ts: Optional[float] = None) -> tuple[VoiceTranscriptRow, ...]:
        """Rows whose text matches ``query`` (the FTS boolean subset session search accepts: terms ANDed,
        ``OR`` groups, ``NOT``, quotes and a trailing ``*`` ignored; case-insensitive substring per term),
        newest first, at most ``limit``. ``session_ids`` scopes to those sessions; ``after_ts`` (inclusive)
        and ``before_ts`` (exclusive) bound ``recorded_at``. A query with no positive term matches nothing."""
        ...
