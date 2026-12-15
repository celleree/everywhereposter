import hmac
import os
from pathlib import Path
import socket
import tempfile
import time
import unittest
from unittest.mock import patch

import approval
import bridge
from preflight import Stop
import release_service as service


class BridgeTests(unittest.TestCase):
    def test_peer_and_framing(self):
        left, right = socket.socketpair()
        with left, right:
            bridge.peer(left, os.getuid())
            with self.assertRaisesRegex(Stop, "bridge-peer"):
                bridge.peer(left, os.getuid()+1)
            left.sendall(b"sample")
            left.shutdown(socket.SHUT_WR)
            self.assertEqual(bridge.receive(right, 6), b"sample")
            with self.assertRaisesRegex(Stop, "bridge-length"):
                bridge.receive(right, 6)
            right.sendall(b"oversized")
            with self.assertRaisesRegex(Stop, "bridge-length"):
                bridge.receive(left, 5)

    def test_explicit_verbs_and_pinned_request(self):
        def respond(msg):
            return bridge.answer(msg, b"packet", "a"*64, None, None)
        self.assertEqual(respond(b"request"), b"packet")
        with patch.object(bridge, "observe", return_value=b"sample") as observe:
            for msg in (b"run command", b"host bad", b"host " + b"a"*64 + b"\n"):
                with self.assertRaises(Stop):
                    respond(msg)
            observe.assert_not_called()
            self.assertEqual(respond(b"host " + b"a"*64), b"sample")
            observe.assert_called_once_with(b"a"*64)

    def test_challenge_is_single_use(self):
        key = os.urandom(32)
        plan = dict(registration="test", minimumBytes=1, volumeSHA256="a"*64)
        packets = []

        def replay(msg, limit):
            nonce = msg.split()[1].decode()
            raw = f'ep-running-d-v2|test|{"a"*64}|{nonce}|{int(time.time())}|3'.encode()
            packets.append(raw+b"|" + hmac.digest(key,raw,"sha256").hex().encode())
            return packets[0]
        with patch.object(service, "read", return_value=key), patch.object(bridge, "exchange", replay):
            self.assertEqual(service.observation(plan)["freeBytes"], 3)
            with self.assertRaisesRegex(Stop, "stale-host"):
                service.observation(plan)
        self.assertNotEqual(*packets)

    def test_disconnect_does_not_fall_back_to_guest_disk(self):
        with patch.object(service, "read", return_value=b"k"*32), patch.object(
                bridge, "exchange", side_effect=ConnectionResetError), self.assertRaises(ConnectionResetError):
            service.observation({})

    def test_disconnect_and_bad_client_leave_same_envelope_available(self):
        def attempt(message):
            left, right = socket.socketpair()
            with left, right, patch.object(bridge, "WORKER", os.getuid()):
                def respond(msg):
                    return bridge.answer(msg, b"signed-request", "a"*64, None, None)
                def disconnect(_):
                    left.close()
                    return b"signed-sample"
                left.sendall(message)
                left.shutdown(socket.SHUT_WR)
                with patch.object(bridge, "observe", disconnect):
                    self.assertFalse(bridge.dispatch(right, respond))
                if message == b"request":
                    self.assertEqual(left.recv(256), b"signed-request")
        for message in (b"", b"host bad", b"outcome []", b"host " + b"a"*64, b"request"):
            attempt(message)

    def test_result_retransmission_and_drift(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            pin = "a"*64
            path = root / (pin + ".result.json")
            packet = dict(outcome=dict(approval=pin,status="blocked"),signature="fixture")
            body = approval.encode(packet)
            def send():
                return bridge.answer(b"outcome " + body, b"request", pin, root / "signers", root)
            with patch.object(approval, "authenticate", side_effect=Stop("bad-signature")), self.assertRaises(Stop):
                send()
            self.assertFalse(path.exists())
            with patch.object(approval, "authenticate"):
                sync = os.fsync
                def fail_directory(fd):
                    if os.path.samestat(os.fstat(fd), root.stat()):
                        raise OSError("directory-sync")
                    sync(fd)
                with patch.object(os, "fsync", side_effect=fail_directory):
                    for _ in range(2):
                        with self.assertRaisesRegex(OSError, "directory-sync"):
                            send()
                        self.assertEqual(path.read_bytes(), body)
                self.assertEqual(send(), b"received")
                self.assertEqual(send(), b"received")
                self.assertEqual(path.read_bytes(), body)
                path.write_bytes(b"other")
                with self.assertRaisesRegex(Stop, "outcome-drift"):
                    send()
                self.assertEqual(path.read_bytes(), b"other")
