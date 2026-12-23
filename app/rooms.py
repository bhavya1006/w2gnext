import hmac
import threading
import time
from collections import deque

from .security import random_room_id, random_token


class RoomStore:
    def __init__(self, max_rooms=1000, max_participants=4, chat_limit=200, ttl_minutes=240):
        self.lock = threading.RLock()
        self.rooms = {}
        self.max_rooms = max_rooms
        self.max_participants = max_participants
        self.chat_limit = chat_limit
        self.ttl_seconds = ttl_minutes * 60

    def create(self, password=""):
        with self.lock:
            if len(self.rooms) >= self.max_rooms:
                self.cleanup()
            if len(self.rooms) >= self.max_rooms:
                raise RuntimeError("Maximum number of active rooms reached")
            room_id = random_room_id()
            while room_id in self.rooms:
                room_id = random_room_id()
            host_token = random_token()
            invite_token = random_token()
            self.rooms[room_id] = {
                "id": room_id,
                "password": password,
                "host_token": host_token,
                "invite_token": invite_token,
                "host_id": None,
                "presenter_id": None,
                "control_seq": 0,
                "applied_control_seq": 0,
                "participants": {},
                "chat": deque(maxlen=self.chat_limit),
                "playback": {
                    "state": "pause",
                    "position": 0,
                    "duration": 0,
                    "wall_time": 0,
                    "seq": 0,
                    "media_id": None,
                },
                "created_at": time.time(),
                "updated_at": time.time(),
            }
            return room_id, host_token, invite_token

    def get(self, room_id):
        with self.lock:
            return self.rooms.get(room_id)

    def room_count(self):
        with self.lock:
            return len(self.rooms)

    def cleanup(self):
        cutoff = time.time() - self.ttl_seconds
        with self.lock:
            expired = [rid for rid, room in self.rooms.items() if room["updated_at"] < cutoff]
            for rid in expired:
                del self.rooms[rid]
            return len(expired)

    def join(
        self,
        room_id,
        display_name,
        password,
        ws,
        invite_token=None,
        host_token=None,
        reconnect_token=None,
    ):
        with self.lock:
            room = self.rooms.get(room_id)
            if not room:
                return None, "Room not found"
            if (invite_token is not None
                    and (not isinstance(invite_token, str) or not invite_token.isascii()
                         or not hmac.compare_digest(room["invite_token"], invite_token))):
                return None, "Invalid invitation link"
            if not hmac.compare_digest(room["password"].encode(), password.encode()):
                return None, "Incorrect room password"

            is_host = (
                isinstance(host_token, str)
                and host_token.isascii()
                and hmac.compare_digest(room["host_token"], host_token)
            )
            participant = None
            if reconnect_token:
                if not isinstance(reconnect_token, str) or not reconnect_token.isascii():
                    return None, "Invalid reconnect token"
                participant = next(
                    (
                        item for item in room["participants"].values()
                        if hmac.compare_digest(item["reconnect_token"], reconnect_token)
                    ),
                    None,
                )
                if participant is None and not is_host:
                    return None, "Invalid reconnect token"
            elif host_token and not is_host:
                return None, "Invalid host token"

            if is_host and room["host_id"] in room["participants"]:
                participant = room["participants"][room["host_id"]]

            connected_count = sum(item["connected"] for item in room["participants"].values())
            if (participant is None or not participant["connected"]) and connected_count >= self.max_participants:
                return None, "Room is full"

            now = time.time()
            if participant is None:
                participant_id = random_token()
                participant = {
                    "id": participant_id,
                    "reconnect_token": random_token(),
                    "name": display_name[:24],
                    "joined_at": now,
                    "connected": False,
                    "ws": None,
                }
                room["participants"][participant_id] = participant
            participant["name"] = display_name[:24]
            participant["ws"] = ws
            participant["connected"] = True
            participant["heartbeat"] = now
            if is_host:
                room["host_id"] = participant["id"]
            room["updated_at"] = now
            return {
                "id": participant["id"],
                "reconnect_token": participant["reconnect_token"],
                "is_host": is_host or room["host_id"] == participant["id"],
            }, None

    def leave(self, room_id, participant_id, ws=None, revoke_reconnect=False):
        with self.lock:
            room = self.rooms.get(room_id)
            if not room:
                return False
            participant = room["participants"].get(participant_id)
            if not participant or (ws is not None and participant["ws"] is not ws):
                return False
            participant["connected"] = False
            participant["ws"] = None
            if revoke_reconnect:
                participant["reconnect_token"] = random_token()
            if room["presenter_id"] == participant_id:
                room["presenter_id"] = None
                room["playback"]["state"] = "pause"
            room["updated_at"] = time.time()
            return True

    def participant(self, room_id, participant_id):
        with self.lock:
            room = self.rooms.get(room_id)
            participant = room["participants"].get(participant_id) if room else None
            if not participant or not participant["connected"]:
                return None
            return {
                "id": participant["id"],
                "name": participant["name"],
                "ws": participant["ws"],
            }

    def connected_participants(self, room_id):
        with self.lock:
            room = self.rooms.get(room_id)
            if not room:
                return []
            return [
                {"id": item["id"], "name": item["name"]}
                for item in room["participants"].values()
                if item["connected"]
            ]

    def connected_sockets(self, room_id):
        with self.lock:
            room = self.rooms.get(room_id)
            if not room:
                return []
            return [
                {"id": item["id"], "ws": item["ws"]}
                for item in room["participants"].values()
                if item["connected"]
            ]

    def is_host(self, room_id, participant_id):
        with self.lock:
            room = self.rooms.get(room_id)
            return bool(room and room["host_id"] == participant_id)

    def is_presenter(self, room_id, participant_id):
        with self.lock:
            room = self.rooms.get(room_id)
            return bool(room and room["presenter_id"] == participant_id)

    def claim_presenter(self, room_id, participant_id):
        with self.lock:
            room = self.rooms.get(room_id)
            participant = room["participants"].get(participant_id) if room else None
            if not participant or not participant["connected"]:
                return None, "Participant is not connected"
            previous_id = room["presenter_id"]
            room["presenter_id"] = participant_id
            room["control_seq"] += 1
            room["applied_control_seq"] = room["control_seq"]
            room["playback"] = {
                "state": "pause",
                "position": 0,
                "duration": 0,
                "wall_time": time.time(),
                "seq": room["control_seq"],
                "media_id": None,
            }
            room["updated_at"] = time.time()
            return {
                "previous_id": previous_id,
                "presenter_id": participant_id,
                "playback": dict(room["playback"]),
            }, None

    def touch_heartbeat(self, room_id, participant_id):
        with self.lock:
            room = self.rooms.get(room_id)
            participant = room["participants"].get(participant_id) if room else None
            if not participant or not participant["connected"]:
                return False
            participant["heartbeat"] = time.time()
            return True

    def request_playback(self, room_id, participant_id):
        with self.lock:
            room = self.rooms.get(room_id)
            requester = room["participants"].get(participant_id) if room else None
            presenter = room["participants"].get(room["presenter_id"]) if room and room["presenter_id"] else None
            if not requester or not requester["connected"]:
                return None, "Participant is not connected"
            if not presenter or not presenter["connected"]:
                return None, "No movie presenter is connected"
            room["control_seq"] += 1
            room["updated_at"] = time.time()
            return {
                "presenter": {"id": presenter["id"], "ws": presenter["ws"]},
                "seq": room["control_seq"],
            }, None

    def apply_playback(self, room_id, participant_id, seq, playing, position, duration, wall_time):
        with self.lock:
            room = self.rooms.get(room_id)
            if not room or room["presenter_id"] != participant_id:
                return None, "Only the current presenter may update playback"
            if seq != room["control_seq"]:
                return None, "Stale playback command"
            room["applied_control_seq"] = seq
            room["playback"] = {
                **room["playback"],
                "state": "play" if playing else "pause",
                "position": position,
                "duration": duration,
                "wall_time": wall_time,
                "seq": seq,
            }
            room["updated_at"] = time.time()
            return dict(room["playback"]), None

    def sync_playback(self, room_id, participant_id, seq, playing, position, duration, wall_time):
        with self.lock:
            room = self.rooms.get(room_id)
            if (not room or room["presenter_id"] != participant_id
                    or seq != room["control_seq"]
                    or seq != room["applied_control_seq"]):
                return None
            room["playback"] = {
                **room["playback"],
                "state": "play" if playing else "pause",
                "position": position,
                "duration": duration,
                "wall_time": wall_time,
            }
            room["updated_at"] = time.time()
            return dict(room["playback"])

    def add_chat(self, room_id, participant_id, text):
        with self.lock:
            room = self.rooms.get(room_id)
            participant = room["participants"].get(participant_id) if room else None
            if not participant or not participant["connected"]:
                return None
            message = {
                "sender": participant_id,
                "name": participant["name"],
                "text": text,
                "timestamp": time.time(),
            }
            room["chat"].append(message)
            room["updated_at"] = time.time()
            return message

    def snapshot(self, room_id):
        with self.lock:
            room = self.rooms.get(room_id)
            if not room:
                return None
            return {
                "host_id": room["host_id"],
                "presenter_id": room["presenter_id"],
                "playback": dict(room["playback"]),
                "chat": list(room["chat"]),
                "participants": self.connected_participants(room_id),
            }
