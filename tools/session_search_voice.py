"""Voice-call matches for ``session_search``: what was said on live voice calls, beside the transcript.

A live voice call keeps every utterance in the store's voice record
(``persistence.conversation.voice_transcripts``), not in the transcript the message search reads, so
discovery and search-in-session add these as ``voice_matches``: one entry per matching call, the
matched utterance with the few around it, each marked ``answered_by`` (``voice``: the voice model
heard or said it on its own; ``hermes``: it became, or relayed, a Hermes turn). Text is scrubbed like
every other derived snippet. The time bounds apply to when an utterance was recorded.
"""

from __future__ import annotations

import logging
from typing import Any, Optional, Sequence

from agent.redact import redact_derived_text

logger = logging.getLogger(__name__)

# Utterances scanned before grouping by call: well above the calls a query returns.
_SCAN_LIMIT = 200
# Utterances shown on each side of the match, and the per-utterance text cap.
_AROUND = 2
_TEXT_MAX = 600


def _utterance(row, *, matched: bool = False) -> dict[str, Any]:
    entry = {"speaker": row.speaker.value, "answered_by": row.answered_by,
             "text": redact_derived_text(row.text)[:_TEXT_MAX]}
    if row.delegation_id:
        entry["delegation_id"] = row.delegation_id
    if matched:
        entry["match"] = True
    return entry


def _call_entry(persistence, hit, format_timestamp) -> dict[str, Any]:
    call = persistence.voice_transcripts.read([hit.session_id], call_id=hit.call_id)
    index = next((i for i, row in enumerate(call) if row.id == hit.id), 0)
    window = call[max(index - _AROUND, 0): index + _AROUND + 1]
    return {
        "session_id": hit.session_id, "call_id": hit.call_id, "when": format_timestamp(hit.recorded_at),
        "surface": hit.surface, **({"client": hit.client} if hit.client else {}),
        "utterances": len(call), "delegated": sum(1 for row in call if row.speaker.value == "user" and row.delegation_id),
        "around": [_utterance(row, matched=row.id == hit.id) for row in window],
    }


def voice_matches(persistence, query: str, *, limit: int, format_timestamp,
                  session_ids: Optional[Sequence[str]] = None,
                  after_ts: Optional[float] = None, before_ts: Optional[float] = None) -> list[dict[str, Any]]:
    """Up to ``limit`` matching calls, newest match first; ``[]`` when none match. A failing voice read
    answers ``[]`` too: the record is additive, and the transcript search must still answer."""
    if limit <= 0:
        return []
    try:
        hits = persistence.voice_transcripts.search(
            query, limit=_SCAN_LIMIT, session_ids=session_ids, after_ts=after_ts, before_ts=before_ts)
        firsts: dict[tuple[str, str], Any] = {}
        for hit in hits:
            if len(firsts) >= limit:
                break
            firsts.setdefault((hit.session_id, hit.call_id), hit)
        return [_call_entry(persistence, hit, format_timestamp) for hit in firsts.values()]
    except Exception:  # health: allow BLE001 -- additive recall; never fails the transcript search
        logger.warning("voice transcript search failed for %r", query, exc_info=True)
        return []
