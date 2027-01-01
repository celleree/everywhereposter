#!/usr/bin/env python3
"""Plan a PC release from an exact image receipt and current read-only evidence."""

import argparse
import contextlib
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import socket
import stat
import struct
import subprocess
import sys
import uuid

OWNER = 1100
ENGINE_ID = "5ff76524-8647-4307-9a86-ea6ef47af563"
DOCKER_SOCKET = Path("/run/user/1100/docker.sock")
BOOT_ID = Path("/proc/sys/kernel/random/boot_id")
SHA = re.compile(r"[0-9a-f]{40}")
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
HEX = re.compile(r"[0-9a-f]{64}")
MIGRATION = re.compile(r"[0-9]{14}_[a-z0-9_]+")
BASELINE = "20260808000000_existing_schema_baseline"
DATABASE = "postiz-db-local"
ROLE = "postiz-user"
LIMIT = 256 * 1024
CONTAINER_FORMAT = ('{{json .Id}}\t{{json .Image}}\t{{json .State.Status}}\t'
                    '{{json .State.StartedAt}}\t{{json .RestartCount}}\t'
                    '{{with index .State "Health"}}{{json .Status}}{{else}}null{{end}}\t'
                    '{{json (index .Config.Labels "com.docker.compose.project")}}\t'
                    '{{json (index .Config.Labels "com.docker.compose.service")}}')
MIGRATION_SQL = """\
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL search_path = pg_catalog;
SELECT current_database(), current_user, pg_is_in_recovery();
SELECT migration_name, checksum, started_at IS NOT NULL, finished_at IS NOT NULL,
       rolled_back_at IS NOT NULL, applied_steps_count
FROM public._prisma_migrations ORDER BY migration_name COLLATE "C", id COLLATE "C" LIMIT 513;
ROLLBACK;
"""


class Stop(Exception):
    """A failed preflight with a stable, non-sensitive reason."""


def need(condition, reason):
    if not condition:
        raise Stop(reason)


def unique_keys(pairs):
    result = {}
    for key, value in pairs:
        need(key not in result, "receipt-duplicate-key")
        result[key] = value
    return result


def read_receipt(path, digest):
    need(HEX.fullmatch(digest), "receipt-digest-format")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        meta = os.fstat(file.fileno())
        need(stat.S_ISREG(meta.st_mode) and 0 < meta.st_size <= LIMIT, "receipt-file")
        raw = file.read(LIMIT + 1)
    need(len(raw) == meta.st_size and hashlib.sha256(raw).hexdigest() == digest, "receipt-digest-mismatch")
    packet = json.loads(raw, object_pairs_hook=unique_keys)
    return parse_receipt(packet)


def parse_receipt(packet):
    need(isinstance(packet, dict), "receipt-shape")
    for key in ("candidateSha", "previousSha"):
        need(isinstance(packet.get(key), str) and SHA.fullmatch(packet[key]), "receipt-source-sha")
    for key in ("candidateDigest", "candidateImageId", "previousImageId"):
        need(isinstance(packet.get(key), str) and DIGEST.fullmatch(packet[key]), "receipt-image-digest")
    for key in ("syntheticRecordsPreserved", "previousClientCompatible", "ownedResourcesRemoved"):
        need(packet.get(key) is True, "receipt-verification-incomplete")
    for key in ("baselineMigrations", "candidateMigrations"):
        rows = packet.get(key)
        need(isinstance(rows, dict) and 0 < len(rows) <= 512, "receipt-migration-map")
        need(all(MIGRATION.fullmatch(name) and isinstance(value, str) and HEX.fullmatch(value)
                 for name, value in rows.items()), "receipt-migration-identity")
    need(all(packet["candidateMigrations"].get(name) == checksum
             for name, checksum in packet["baselineMigrations"].items()), "receipt-history-rewritten")
    return packet


def pending_migrations(raw, receipt):
    lines = raw.splitlines()
    need(lines and lines[0].split("\t") == [DATABASE, ROLE, "f"], "database-identity")
    observed = {}
    for line in lines[1:]:
        fields = line.split("\t")
        need(len(fields) == 6, "migration-history-shape")
        name, checksum, started, finished, rolled_back, steps = fields
        need(MIGRATION.fullmatch(name) and HEX.fullmatch(checksum) and name not in observed,
             "migration-history-identity")
        need((started, finished, rolled_back) == ("t", "t", "f") and
             (steps == "1" or (name == BASELINE and steps == "0")), "migration-history-incomplete")
        observed[name] = checksum
    need(observed == receipt["baselineMigrations"], "migration-history-drift")
    candidate = receipt["candidateMigrations"]
    return {name: candidate[name] for name in sorted(candidate.keys() - observed.keys())}


def run(args, reason, *, data=None, pass_fds=()):
    # The subprocess environment is independent of user Docker contexts and Postgres settings.
    env = {"PATH": "/usr/sbin:/usr/bin:/bin", "LC_ALL": "C", "HOME": "/home/ep-prod"}
    try:
        result = subprocess.run(args, input=data, capture_output=True, env=env, cwd="/",
                                timeout=15, pass_fds=pass_fds, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise Stop(reason) from None
    need(result.returncode == 0 and not result.stderr and len(result.stdout) <= LIMIT, reason)
    return result.stdout.decode().strip()


def target_boot():
    need(os.getenv("WSL_DISTRO_NAME") == "EP-Production" and os.getuid() == os.geteuid() == OWNER, "wrong-target")
    account = pwd.getpwuid(OWNER)
    need((account.pw_name, account.pw_dir) == ("ep-prod", "/home/ep-prod"), "wrong-account")
    return str(uuid.UUID(BOOT_ID.read_text().strip()))


@contextlib.contextmanager
def docker_connection(path=DOCKER_SOCKET, owner=OWNER):
    fd = os.open(path, os.O_PATH | os.O_NOFOLLOW)
    try:
        opened = os.fstat(fd)
        need(stat.S_ISSOCK(opened.st_mode) and opened.st_uid == owner, "docker-socket-identity")
        descriptor = f"/proc/self/fd/{fd}"

        def peer():
            try:
                with socket.socket(socket.AF_UNIX) as connection:
                    connection.settimeout(3)
                    connection.connect(descriptor)
                    creds = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("=iii"))
            except OSError:
                raise Stop("docker-socket-unreachable") from None
            pid, uid, gid = struct.unpack("=iii", creds)
            need(pid > 0 and uid == owner, "docker-socket-peer")
            return pid, uid, gid

        pinned_peer = peer()

        def check():
            need(os.path.samestat(opened, path.lstat()) and peer() == pinned_peer, "docker-socket-drift")

        def docker(*args, data=None):
            check()
            return run(["/usr/bin/docker", "--host", "unix://" + descriptor, *args],
                       "docker-metadata", data=data, pass_fds=(fd,))

        yield docker, check
    finally:
        os.close(fd)


def snapshot(docker, app_id, database_id, previous):
    need(HEX.fullmatch(app_id) and HEX.fullmatch(database_id) and app_id != database_id,
         "container-id")
    identity = docker("info", "--format", "{{json .ID}}\t{{json .DockerRootDir}}\t{{json .SecurityOptions}}")
    engine, root, options = (json.loads(field) for field in identity.split("\t"))
    need(engine == ENGINE_ID and isinstance(options, list) and "name=rootless" in options, "docker-engine-identity")
    root = Path(root)
    need(root.is_absolute() and root.resolve(strict=True) == root and root.is_dir(), "docker-store")
    lines = docker("container", "inspect", "--format", CONTAINER_FORMAT, app_id, database_id).splitlines()
    need(len(lines) == 2, "container-inspect-shape")
    app, db = (tuple(json.loads(field) for field in line.split("\t")) for line in lines)
    need(app[:3] == (app_id, previous, "running") and app[5] == "healthy", "current-app-identity")
    need(db[0] == database_id and db[2] == "running" and db[6:] == ("epprod-live", "postiz-postgres"),
         "database-container-identity")
    return root, app, db


def host_volume(path):
    need(re.fullmatch(r"/mnt/[a-z]", str(path)) and path.resolve(strict=True) == path,
         "windows-volume-path")
    target, kind, source = run(["/usr/bin/findmnt", "-rn", "-o", "TARGET,FSTYPE,SOURCE",
                                "--mountpoint", str(path)], "windows-volume-mount").split()
    need(target == str(path) and kind in ("9p", "drvfs") and
         source in (path.name.upper() + ":\\", path.name.upper() + r":\x5c"), "windows-volume-identity")
    return path


def capacity(path, minimum_bytes, minimum_inodes=None):
    fs = os.statvfs(path)
    free = fs.f_bavail * fs.f_frsize
    need(free >= minimum_bytes, "insufficient-disk-bytes")
    result = {"freeBytes": free, "minimumBytes": minimum_bytes}
    if minimum_inodes is not None:
        need(fs.f_favail >= minimum_inodes, "insufficient-linux-inodes")
        result.update(freeInodes=fs.f_favail, minimumInodes=minimum_inodes)
    return result


def plan(args, receipt, *, observe_windows=None):
    need(args.minimum_free_bytes > 0 and args.minimum_linux_inodes > 0, "capacity-policy")
    boot = target_boot()
    if observe_windows is None:
        backing = host_volume(args.windows_volume)
    else:
        need(args.windows_volume is None, "multiple-volume-sources")
        first_host = observe_windows()
        backing = first_host["volumeSHA256"]
        need(HEX.fullmatch(backing) and first_host["freeBytes"] >= args.minimum_free_bytes, "host-capacity")
    with docker_connection() as (docker, check):
        first = snapshot(docker, args.app_container, args.database_container, receipt["previousImageId"])
        sql = docker("exec", "-i", args.database_container, "psql", "-X", "-qAt", "--no-password", "-F", "\t",
                     "--host=/var/run/postgresql", "--set=ON_ERROR_STOP=1", "--username", ROLE, "--dbname", DATABASE,
                     data=MIGRATION_SQL.encode())
        pending = pending_migrations(sql, receipt)
        available = receipt["candidateImageId"] in docker("image", "ls", "-aq", "--no-trunc").splitlines()
        linux = capacity(first[0], args.minimum_free_bytes, args.minimum_linux_inodes)
        if observe_windows is None:
            windows = capacity(backing, args.minimum_free_bytes)
        else:
            last_host = observe_windows()
            free = min(first_host["freeBytes"], last_host["freeBytes"])
            need(last_host["volumeSHA256"] == backing and free >= args.minimum_free_bytes, "host-capacity")
            windows = {"freeBytes": free, "minimumBytes": args.minimum_free_bytes}
        need(snapshot(docker, args.app_container, args.database_container, receipt["previousImageId"]) == first and
             target_boot() == boot and (observe_windows is not None or host_volume(args.windows_volume) == backing),
             "target-drift")
        check()
    _, app, database = first
    return {"status": "preflight-verified", "boot": boot, "dockerEngineID": ENGINE_ID,
            "appContainer": args.app_container, "appGeneration": {"startedAt": app[3], "restartCount": app[4]},
            "databaseContainer": args.database_container,
            "databaseGeneration": {"startedAt": database[3], "restartCount": database[4]},
            "candidateSha": receipt["candidateSha"],
            "candidateDigest": receipt["candidateDigest"], "candidateImageId": receipt["candidateImageId"],
            "previousSha": receipt["previousSha"], "currentImageId": receipt["previousImageId"],
            "receiptSHA256": args.receipt_sha256, "pendingMigrations": pending,
            "candidateImport": "cached" if available else "required",
            "linuxCapacity": linux, "windowsVolume": str(backing), "windowsCapacity": windows}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--receipt", type=Path, required=True)
    parser.add_argument("--receipt-sha256", required=True)
    parser.add_argument("--app-container", required=True, help="Full container ID from the current release")
    parser.add_argument("--database-container", required=True, help="Full Postiz PostgreSQL container ID")
    parser.add_argument("--windows-volume", type=Path, required=True,
                        help="Mounted Windows volume verified to back this WSL registration")
    parser.add_argument("--minimum-free-bytes", type=int, required=True, help="Reviewed capacity floor for both volumes")
    parser.add_argument("--minimum-linux-inodes", type=int, required=True)
    args = parser.parse_args()
    try:
        print(json.dumps(plan(args, read_receipt(args.receipt, args.receipt_sha256)), sort_keys=True))
    except Stop as error:
        print(json.dumps({"status": "stop", "reason": str(error)}), file=sys.stderr)
        return 1
    except (OSError, ValueError, KeyError, TypeError, IndexError):
        print(json.dumps({"status": "stop", "reason": "preflight-input-or-readback"}), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
