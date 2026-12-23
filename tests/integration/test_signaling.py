import json
import os
import socket
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlsplit

import pytest
from simple_websocket import Client
from simple_websocket import ConnectionClosed


@pytest.fixture(scope="module")
def signaling_server():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    origin = f"http://127.0.0.1:{port}"
    env = os.environ.copy()
    env["APP_ORIGIN"] = "https://stale-origin.example"
    process = subprocess.Popen(
        [
            sys.executable, "-m", "gunicorn", "wsgi:app",
            "--bind", f"127.0.0.1:{port}",
            "--workers", "1",
            "--worker-class", "gthread",
            "--threads", "20",
            "--log-level", "error",
        ],
        cwd=os.path.dirname(os.path.dirname(os.path.dirname(__file__))),
        env=env,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if process.poll() is not None:
                pytest.fail("Gunicorn exited before becoming ready")
            try:
                with urllib.request.urlopen(f"{origin}/health", timeout=0.5) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.1)
        else:
            pytest.fail("Gunicorn did not become ready")
        yield origin
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)


def receive_json(client):
    message = client.receive(timeout=3)
    assert message is not None
    return json.loads(message)


def websocket_headers(origin, browser_origin=None):
    parsed = urlsplit(origin)
    return {
        "Origin": browser_origin or f"{parsed.scheme}://{parsed.hostname}",
    }


def close_client(client):
    try:
        client.close()
    except (ConnectionClosed, OSError):
        pass


def test_origin_check_allows_same_host_despite_stale_config_and_rejects_other_hosts(signaling_server):
    endpoint = signaling_server.replace("http://", "ws://") + "/ws"

    same_origin = Client.connect(endpoint, headers=websocket_headers(signaling_server))
    try:
        same_origin.send(json.dumps({"type":"join", "room":"ABCD", "name":"Test"}))
        assert receive_json(same_origin)["code"] == "join_failed"
    finally:
        close_client(same_origin)

    cross_origin = Client.connect(
        endpoint,
        headers=websocket_headers(signaling_server, "https://attacker.example"),
    )
    try:
        assert receive_json(cross_origin)["code"] == "origin_denied"
    finally:
        close_client(cross_origin)


def test_websocket_join_chat_and_peer_signaling(signaling_server):
    origin = signaling_server
    with urllib.request.urlopen(
        urllib.request.Request(
            f"{origin}/api/rooms",
            data=json.dumps({"password":"party"}).encode(),
            headers={"Content-Type":"application/json"},
            method="POST",
        )
    ) as response:
        room = json.loads(response.read())

    host = Client.connect(
        origin.replace("http://", "ws://") + "/ws",
        headers=websocket_headers(origin),
    )
    guest = None
    try:
        host.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Host",
            "password":"party",
            "invite_token":room["invite_token"],
            "host_token":room["host_token"],
        }))
        host_joined = receive_json(host)
        assert host_joined["type"] == "joined"
        assert host_joined["host"] is True

        guest = Client.connect(
            origin.replace("http://", "ws://") + "/ws",
            headers=websocket_headers(origin),
        )
        guest.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Guest",
            "password":"party",
        }))
        guest_joined = receive_json(guest)
        assert guest_joined["type"] == "joined"
        assert guest_joined["host"] is False
        assert guest_joined["host_id"] == host_joined["participant_id"]
        joined_notice = receive_json(host)
        assert joined_notice["type"] == "participant_joined"

        guest.send(json.dumps({"type":"chat", "text":"Can you hear me?"}))
        assert receive_json(guest)["message"]["text"] == "Can you hear me?"
        assert receive_json(host)["message"]["text"] == "Can you hear me?"

        offer = {"type":"offer", "to":guest_joined["participant_id"],
                 "sdp":{"type":"offer", "sdp":"test-offer"}}
        host.send(json.dumps(offer))
        received_offer = receive_json(guest)
        assert received_offer["from"] == host_joined["participant_id"]
        assert received_offer["sdp"] == offer["sdp"]

        guest.send(json.dumps({
            "type":"ice",
            "to":host_joined["participant_id"],
            "candidate":{"candidate":"candidate:test"},
        }))
        received_candidate = receive_json(host)
        assert received_candidate["type"] == "ice"
        assert received_candidate["from"] == guest_joined["participant_id"]

        host.send(json.dumps({
            "type":"media_role",
            "to":guest_joined["participant_id"],
            "stream_id":"screen-stream",
            "role":"screen",
        }))
        screen_role = receive_json(guest)
        assert screen_role["type"] == "media_role"
        assert screen_role["role"] == "screen"

        guest.send(json.dumps({"type":"presenter_claim"}))
        claim = receive_json(guest)
        assert claim["type"] == "presenter_changed"
        assert claim["presenter_id"] == guest_joined["participant_id"]
        assert receive_json(host)["type"] == "presenter_changed"

        host.send(json.dumps({
            "type":"playback",
            "state":"play",
            "duration":120,
            "position":12.5,
        }))
        request = receive_json(guest)
        assert request["type"] == "playback_request"
        assert request["from"] == host_joined["participant_id"]
        guest.send(json.dumps({
            "type":"playback_applied",
            "control_seq":request["seq"],
            "playing":True,
            "position":12.5,
            "duration":120,
            "wall_time":time.time(),
        }))
        playback = receive_json(guest)
        assert playback["type"] == "playback"
        assert playback["state"] == "play"
        assert playback["position"] == 12.5
        assert receive_json(host)["position"] == 12.5

        guest.send(json.dumps({"type":"presentation_ended"}))
        assert receive_json(guest)["type"] == "presentation_ended"
        assert receive_json(host)["type"] == "presentation_ended"

        host.send(json.dumps({
            "type":"playback",
            "state":"seek",
            "position":True,
            "duration":120,
        }))
        assert receive_json(host)["code"] == "invalid_message"
    finally:
        host.close()
        if guest:
            guest.close()


def test_leave_requires_join_and_reuses_room_cleanup(signaling_server):
    origin = signaling_server
    with urllib.request.urlopen(
        urllib.request.Request(
            f"{origin}/api/rooms",
            data=b"{}",
            headers={"Content-Type":"application/json"},
            method="POST",
        )
    ) as response:
        room = json.loads(response.read())

    endpoint = origin.replace("http://", "ws://") + "/ws"
    guest = Client.connect(endpoint, headers=websocket_headers(origin))
    host = None
    try:
        guest.send(json.dumps({"type":"leave"}))
        invalid = receive_json(guest)
        assert invalid["type"] == "error"
        assert invalid["message"] == "Join first"

        host = Client.connect(endpoint, headers=websocket_headers(origin))
        host.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Host",
            "host_token":room["host_token"],
        }))
        host_joined = receive_json(host)
        assert host_joined["type"] == "joined"

        guest.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Guest",
        }))
        guest_joined = receive_json(guest)
        assert guest_joined["type"] == "joined"
        assert receive_json(host)["type"] == "participant_joined"

        guest.send(json.dumps({"type":"presenter_claim"}))
        assert receive_json(guest)["type"] == "presenter_changed"
        assert receive_json(host)["type"] == "presenter_changed"

        guest.send(json.dumps({"type":"leave"}))
        left = receive_json(host)
        assert left == {
            "type":"participant_left",
            "participant_id":guest_joined["participant_id"],
        }
        presenter = receive_json(host)
        assert presenter["type"] == "presenter_changed"
        assert presenter["presenter_id"] is None
    finally:
        close_client(guest)
        if host:
            close_client(host)


def test_kicked_participant_cannot_reconnect_with_old_token(signaling_server):
    origin = signaling_server
    with urllib.request.urlopen(
        urllib.request.Request(
            f"{origin}/api/rooms",
            data=b"{}",
            headers={"Content-Type":"application/json"},
            method="POST",
        )
    ) as response:
        room = json.loads(response.read())

    endpoint = origin.replace("http://", "ws://") + "/ws"
    host = Client.connect(endpoint, headers=websocket_headers(origin))
    guest = Client.connect(endpoint, headers=websocket_headers(origin))
    rejoin = None
    try:
        host.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Host",
            "host_token":room["host_token"],
        }))
        host_joined = receive_json(host)
        assert host_joined["type"] == "joined"

        guest.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Guest",
        }))
        guest_joined = receive_json(guest)
        assert guest_joined["type"] == "joined"
        assert receive_json(host)["type"] == "participant_joined"

        host.send(json.dumps({"type":"kick", "target":guest_joined["participant_id"]}))
        assert receive_json(guest)["type"] == "kicked"
        assert receive_json(host) == {
            "type":"participant_left",
            "participant_id":guest_joined["participant_id"],
        }

        rejoin = Client.connect(endpoint, headers=websocket_headers(origin))
        rejoin.send(json.dumps({
            "type":"join",
            "room":room["room_id"],
            "name":"Guest",
            "reconnect_token":guest_joined["reconnect_token"],
        }))
        rejected = receive_json(rejoin)
        assert rejected["type"] == "error"
        assert rejected["code"] == "join_failed"
        assert rejected["message"] == "Invalid reconnect token"
    finally:
        close_client(host)
        close_client(guest)
        if rejoin:
            close_client(rejoin)
