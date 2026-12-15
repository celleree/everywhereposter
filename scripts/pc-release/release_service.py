"""Process one signed request from a local mailbox. No network listener or command input."""
import fcntl
import hmac
import os
from pathlib import Path
import secrets
import stat
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))
import preflight
import bridge
from approval import NAMESPACE, decode, digest, encode, publish, require_current, sign, verify_envelope
from preflight import LIMIT, HEX, Stop, need

CONFIG = Path("/etc/epprod-release")
STATE = Path("/home/ep-prod/.local/state/epprod-release")
RUNTIME_STOP = Path("/run/user/1100/epprod-release.stop")
# Each action has a separately observed postcondition. No migration, cleanup or rollback verb.
GATES = {
    "prepare": "exact-platform-image fallback-retained watchers dependencies routes capacity histories-compatible release-lock",
    "hold": "direct-closed public-closed internal-closed persistent-dispatch-hold watchers",
    "drain": "writers-idle queues-preserved no-ambiguous-sends histories-compatible",
    "backup": "capacity source-bound encrypted nonempty protected fingerprints-stable",
    "restore": "network-isolated fingerprints-match ledger-match",
    "start": "exact-image guarded-start zero-restarts dependencies",
    "health": "healthy fallback-compatible queues-preserved watchers",
    "routes": "direct public redirect standby dispatch-held",
    "reopen": "dispatch-verified queues-preserved watchers",
    "final": "exact-image healthy zero-restarts dependencies routes queues-preserved watchers dispatch-verified",
}


def read(path, maximum=LIMIT):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        need(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= maximum, "unsafe-input")
        raw = stream.read(maximum + 1)
        need(len(raw) == info.st_size, "input-drift")
        return raw


def host(plan, raw, key, challenge):
    # Windows signs only inventory. Its key cannot authorize a deployment.
    message, mac = raw.strip().rsplit(b"|", 1)
    need(len(key) == 32 and hmac.compare_digest(hmac.digest(key, message, "sha256").hex().encode(), mac),
         "host-signature")
    version, registration, volume, echoed, timestamp, free = message.decode("ascii").split("|")
    need(version == "ep-running-d-v2" and echoed == challenge and volume == plan["volumeSHA256"] and
         timestamp.isdecimal() and free.isdecimal() and registration == plan["registration"] and
         0 <= time.time() - int(timestamp) <= 5, "stale-host")
    need(int(free) >= plan["minimumBytes"], "windows-capacity")
    return dict(volumeSHA256=volume, freeBytes=int(free))


def observation(plan):
    challenge = digest(encode([plan, secrets.token_hex(32)]))
    key = read(CONFIG / "host.key", 32)
    raw = bridge.exchange(b"host " + challenge.encode(), 512)
    return host(plan, raw, key, challenge)


def inspect_guest(plan, receipt):
    args = SimpleNamespace(app_container=plan["app"], database_container=plan["database"],
                           minimum_free_bytes=plan["minimumBytes"], minimum_linux_inodes=plan["minimumInodes"],
                           windows_volume=None, receipt_sha256=plan["receiptSHA256"])
    result = preflight.plan(args, receipt, observe_windows=lambda: observation(plan))
    need(result["boot"] == plan["boot"] and not result["pendingMigrations"] and
         result["appGeneration"] == dict(startedAt=plan["appStarted"], restartCount=0) and
         result["databaseGeneration"] == dict(startedAt=plan["databaseStarted"], restartCount=0),
         "guest-drift")


def action(request):
    # Only a separately provisioned, root-owned, reviewed adapter can operate the guest.
    path = CONFIG / "actions.py"
    info = path.lstat()
    need(info.st_uid == 0 and not info.st_mode & 0o022 and path.resolve() == path, "unsafe-adapter")
    source = read(path, 2 * 1024 * 1024)
    need(digest(source) == request["plan"]["actionsSHA256"], "adapter-drift")
    with tempfile.TemporaryFile() as script:
        script.write(source)
        script.seek(0)
        result = subprocess.run(["/usr/bin/python3", "-ISB", f"/proc/self/fd/{script.fileno()}"],
                                input=encode(request), pass_fds=(script.fileno(),), cwd="/",
                                env={"PATH": "/usr/bin:/bin", "HOME": "/home/ep-prod", "LC_ALL": "C"},
                                capture_output=True, timeout=600)
    need(result.returncode == 0 and not result.stderr and len(result.stdout) <= LIMIT, "adapter-failed")
    return decode(result.stdout)


def save(root, lock, state, filename="journal.json"):
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as out:
        out.write(encode(state))
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, root / filename)
    os.fsync(lock)


def require_absent(marker):
    try:
        marker.lstat()
    except FileNotFoundError:
        return
    raise Stop("unresolved-journal")


def persist_block(root, lock, state, unresolved, runtime_stop):
    try:
        save(root, lock, state)
    except Exception:
        # Keep the last evidence without allocating a new file on a full disk.
        try:
            os.rename(root / "journal.json", unresolved)
            os.fsync(lock)
        except OSError:
            # The guest supplies independent runtime storage for a read-only disk.
            if runtime_stop is not None:
                runtime_stop.mkdir(mode=0o700)
            raise
        raise


def validate_result(result, approval, plan, intent, backup):
    stage = intent["stage"]
    expected = dict(approval=approval, boot=plan["boot"], stage=stage, nonce=intent["nonce"],
                    checks=GATES[stage].split(), settled=True)
    need(set(result) == set(expected) | {"proof", "archive"} and
         all(result[k] == v for k, v in expected.items()) and result["settled"] is True and
         HEX.fullmatch(result["proof"]), "action-evidence")
    if stage == "backup":
        need(HEX.fullmatch(result["archive"] or ""), "backup-missing")
    else:
        need(result["archive"] == backup, "archive-drift")


def report(state, plan, mailbox, key):
    complete = state["status"] == "complete"
    need(complete or state["status"] == "blocked", "nonterminal")
    completed = state["completed"]
    body = dict(approval=state["approval"], status=state["status"], failedStage=state.get("failedStage"),
                image=plan["candidateImageId"] if complete else None,
                publishing=("open" if plan["reopen"] else "held") if complete else "unknown",
                backup=completed.get("backup", {}).get("archive"),
                proofs={stage: row["proof"] for stage, row in completed.items()})
    # Ed25519 signatures over the same bytes are deterministic. Keep terminal evidence
    # immutable even if the mailbox loses the result after a successful rename.
    packet = dict(outcome=body, signature=sign(encode(body), key, NAMESPACE + "-outcome"))
    destination = mailbox / (state["approval"] + ".result.json")
    try:
        existing = read(destination)
    except FileNotFoundError:
        publish(destination, packet)
    else:
        need(existing == encode(packet), "outcome-drift")


def process(packet, root, signers, guard, inspect, call, notify=None, *, runtime_stop=None):
    receipt = verify_envelope(packet, signers)
    plan = packet["plan"]
    approval = digest(encode(plan))
    need(root.is_absolute() and root.resolve() == root, "state-path")
    lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(lock)
        need(info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o700, "state-owner")
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        unresolved = root / "unresolved.json"
        require_absent(unresolved)
        if runtime_stop is not None:
            require_absent(runtime_stop)
        # Provision once, off-line. A missing journal must never reset replay protection.
        state = decode(read(root / "journal.json", 4 * 1024 * 1024))
        if state["approval"] != approval:
            require_current(plan)
            need(state["status"] in ("ready", "complete") and approval not in state["used"] and
                 state["currentImage"] == plan["previousImageId"], "prior-release")
            # Preserve the previous release's completed evidence before advancing.
            if state["status"] == "complete":
                need(HEX.fullmatch(state["approval"]), "journal-identity")
                previous = root / (state["approval"] + ".json")
                if not os.path.lexists(previous):
                    save(root, lock, state, previous.name)
                need(read(previous, 4 * 1024 * 1024) == encode(state), "prior-evidence")
            state = dict(approval=approval, used=state["used"] + [approval], status="active",
                         currentImage=plan["previousImageId"], completed={}, intent=None)
            save(root, lock, state)
        if state["status"] in ("complete", "blocked"):
            if notify:
                # A previous worker may have exited between rename and directory sync.
                os.fsync(lock)
                notify(state, plan)
            if state["status"] == "complete":
                return "already-complete"
        need(state["status"] == "active", "release-blocked")
        order = [s for s in GATES if s != "reopen" or plan["reopen"]]
        done = state["completed"]
        need(set(done) == set(order[:len(done)]) and len(done) < len(order)
             and state["used"][-1] == approval and state["currentImage"] == plan["previousImageId"], "journal-order")
        backup = None
        for name in order[:len(done)]:
            row = done[name]
            need(HEX.fullmatch(row["nonce"]), "journal-nonce")
            validate_result(row, approval, plan, dict(stage=name, nonce=row["nonce"]), backup)
            backup = row["archive"]
        stage = order[len(done)] if state["intent"] is not None else "admission"
        try:
            def check():
                require_current(plan, "approval-expired")
                guard(plan)
                require_current(plan, "approval-expired")

            check()
            if not done and state["intent"] is None:
                inspect(plan, receipt)
            for stage in order[len(done):]:
                check()
                intent = state["intent"]
                if intent is None:
                    intent = dict(stage=stage, nonce=secrets.token_hex(32))
                    state["intent"] = intent
                    save(root, lock, state)
                    mode = "perform"
                else:
                    need(set(intent) == {"stage", "nonce"} and intent["stage"] == stage and
                         HEX.fullmatch(intent["nonce"]), "intent-drift")
                    mode = "reconcile"
                request = dict(approval=approval, plan=plan, completed=done, **intent)
                if mode == "perform":
                    need(call(dict(request, mode="check")) == dict(ready=intent["nonce"]), "prerequisite")
                    check()
                    need(call(dict(request, mode=mode)) == dict(accepted=intent["nonce"]), "action-failed")
                # On process loss the only permitted operation for this intent is observation.
                result = call(dict(request, mode="reconcile"))
                check()
                validate_result(result, approval, plan, intent, backup)
                backup = result["archive"]
                done[stage] = result
                state["intent"] = None
                if stage == "final":
                    state.update(status="complete", currentImage=plan["candidateImageId"])
                save(root, lock, state)
        except Exception:
            state["status"] = "blocked"
            state["failedStage"] = stage
            persist_block(root, lock, state, unresolved, runtime_stop)
            if notify:
                notify(state, plan)
            raise
        if notify:
            notify(state, plan)
        return "publishing-open" if plan["reopen"] else "publishing-held"
    finally:
        os.close(lock)


def guard(plan):
    need(preflight.target_boot() == plan["boot"], "boot-drift")
    observation(plan)
    need(preflight.target_boot() == plan["boot"], "boot-drift")


def main():
    os.umask(0o077)
    try:
        preflight.target_boot()
        try:
            raw = bridge.exchange(b"request", 2 * LIMIT)
        except FileNotFoundError:
            return 0
        def notify(state, plan):
            report(state, plan, STATE, CONFIG / "result_key")
            outcome = read(STATE / (state["approval"] + ".result.json"))
            need(bridge.exchange(b"outcome " + outcome, 64) == b"received", "result-delivery")

        print(process(decode(raw), STATE, CONFIG / "allowed_signers", guard, inspect_guest, action, notify,
                      runtime_stop=RUNTIME_STOP))
        return 0
    except Exception as error:
        print("STOP", str(error) if isinstance(error, Stop) else "release-service-error", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
