"""Pass one signed plan, challenged host observations and a signed outcome across WSL."""
import os
from pathlib import Path
import socket
import stat
import struct
import subprocess
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from approval import decode, digest, encode, publish, verify_outcome
from preflight import HEX, LIMIT, need

ADDRESS = Path("/mnt/wsl/epprod-release.sock")
POWERSHELL = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe"
COORDINATOR, WORKER = 1000, 1100


def peer(conn, expected):
    _, uid, _ = struct.unpack("3i", conn.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    need(uid == expected, "bridge-peer")


def receive(conn, maximum):
    buf = bytearray()
    until = time.monotonic() + 30
    while len(buf) <= maximum:
        conn.settimeout(max(0, until - time.monotonic()))
        chunk = conn.recv(min(65536, maximum + 1 - len(buf)))
        if not chunk:
            break
        buf.extend(chunk)
    need(0 < len(buf) <= maximum, "bridge-length")
    return bytes(buf)


def exchange(message, limit):
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(5)
        conn.connect(str(ADDRESS))
        peer(conn, COORDINATOR)
        conn.sendall(message)
        conn.shutdown(socket.SHUT_WR)
        return receive(conn, limit)


def observe(challenge):
    script = Path(__file__).with_name("observe-host.ps1").read_text("ascii")
    row = subprocess.run([POWERSHELL, "-NoLogo", "-NonInteractive", "-NoProfile", "-Command", script],
                         input=challenge + b"\n", capture_output=True, timeout=22)
    need(row.returncode == 0 and not row.stderr and len(row.stdout.splitlines()) == 1, "host-observer")
    return row.stdout.strip()


def answer(message, raw, approval, signers, folder):
    if message == b"request":
        return raw
    verb, body = message.split(b" ", 1)
    if verb == b"host":
        need(HEX.fullmatch(body.decode("ascii")), "challenge")
        return observe(body)
    need(verb == b"outcome", "bridge-verb")
    packet = decode(body)
    verify_outcome(packet, approval, signers)
    need(set(packet) == {"outcome", "signature"} and encode(packet) == body, "result-envelope")
    path = folder / (approval + ".result.json")
    if not os.path.lexists(path):
        publish(path, packet)
    need(path.read_bytes() == body, "outcome-drift")
    return b"received"


def serve(respond, *, seconds=3900):
    need(os.getuid() == os.geteuid() == COORDINATOR and os.getenv("WSL_DISTRO_NAME") == "Ubuntu", "bridge-owner")
    parent = ADDRESS.parent
    st = parent.lstat()
    need(parent.resolve() == parent and st.st_uid == 0 and st.st_mode & stat.S_ISVTX and
         os.path.ismount(parent), "bridge-directory")
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(str(ADDRESS))
        original = ADDRESS.lstat()
        try:
            # Limit socket access to the coordinator and the guest's regular account.
            entries = [(1, 6, 0xffffffff), (2, 6, WORKER), (4, 0, 0xffffffff),
                       (16, 6, 0xffffffff), (32, 0, 0xffffffff)]
            acl = struct.pack("<I", 2) + b"".join(struct.pack("<HHI", *entry) for entry in entries)
            os.setxattr(ADDRESS, "system.posix_acl_access", acl)
            need(os.getxattr(ADDRESS, "system.posix_acl_access") == acl, "bridge-acl")
            server.listen(2)
            print("BRIDGE_READY", flush=True)
            deadline = time.monotonic() + seconds
            while True:
                server.settimeout(max(0, deadline - time.monotonic()))
                with server.accept()[0] as conn:
                    peer(conn, WORKER)
                    message = receive(conn, LIMIT)
                    reply = respond(message)
                    conn.settimeout(5)
                    conn.sendall(reply)
                    if reply == b"received":
                        return
        finally:
            if os.path.samestat(original, ADDRESS.lstat()):
                ADDRESS.unlink()


if __name__ == "__main__":
    os.umask(0o077)
    folder, signers = map(Path, sys.argv[1:])
    info = folder.lstat()
    need(folder.resolve() == folder and stat.S_ISDIR(info.st_mode) and info.st_uid == COORDINATOR
         and stat.S_IMODE(info.st_mode) == 0o700, "bridge-outbox")
    raw = (folder / "request.json").read_bytes()
    need(len(raw) <= 2 * LIMIT, "request-size")
    approval = digest(encode(decode(raw)["plan"]))
    serve(lambda msg: answer(msg, raw, approval, signers, folder))
