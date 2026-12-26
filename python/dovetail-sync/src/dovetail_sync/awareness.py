"""The awareness states of the sessions in each room, in memory."""

from __future__ import annotations

from typing import Any


class AwarenessStates:
    """The last awareness state of each session in each room, with its time."""

    def __init__(self) -> None:
        self._rooms: dict[str, dict[str, tuple[dict[str, Any], float]]] = {}

    def __len__(self) -> int:
        """The rooms with states."""
        return len(self._rooms)

    def set(self, room: str, session_id: str, state: dict[str, Any], at: float) -> None:
        self._rooms.setdefault(room, {})[session_id] = (state, at)

    def remove(self, room: str, session_id: str) -> bool:
        """Removes a state. False when there is none."""
        states = self._rooms.get(room)
        if not states or session_id not in states:
            return False
        del states[session_id]
        if not states:
            del self._rooms[room]
        return True

    def older_than(self, limit: float) -> list[tuple[str, str]]:
        """The room and the session id of each state from before ``limit``."""
        return [
            (room, session_id)
            for room, states in self._rooms.items()
            for session_id, (_, at) in states.items()
            if at < limit
        ]
