"""One detached OpenSSH approval over a fixed PC release and its evidence."""
import argparse
import base64
import hashlib
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from preflight import DIGEST, ENGINE_ID, HEX, LIMIT, SHA, need, parse_receipt, unique_keys

NAMESPACE = "everywhereposter-pc-release-v1"
TARGET = "EP-Production/epprod-live"
FIELDS = """target boot engine app database appStarted databaseStarted registration volumeSHA256 minimumBytes minimumInodes
            candidateSha candidateDigest candidateImageId previousSha previousImageId fallbackImage
            receiptSHA256 actionsSHA256 releaseEvidenceSHA256 reopen issued expires""".split()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()


def decode(raw):
    return json.loads(raw, object_pairs_hook=unique_keys)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def validate_scope(plan, raw):
    need(set(plan) == set(FIELDS) and plan["target"] == TARGET and plan["engine"] == ENGINE_ID, "scope")
    for field in ("boot", "registration"):
        need(str(uuid.UUID(plan[field])) == plan[field], "target-uuid")
    for field in ("app", "database", "volumeSHA256", "actionsSHA256", "releaseEvidenceSHA256"):
        need(HEX.fullmatch(plan[field]), "invalid-pin")
    need(plan["app"] != plan["database"] and type(plan["reopen"]) is bool, "scope")
    for field in ("appStarted", "databaseStarted"):
        need(re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?Z", plan[field]), "generation")
    for field in ("issued", "expires", "minimumBytes", "minimumInodes"):
        need(type(plan[field]) is int and plan[field] > 0, "policy")
    need(plan["issued"] < plan["expires"] <= plan["issued"] + 3600, "approval-time")
    need(plan["minimumBytes"] >= 16 * 1024**3 and plan["minimumInodes"] >= 1_000_000, "capacity-floor")
    need(0 < len(raw) <= LIMIT and digest(raw) == plan["receiptSHA256"], "receipt-digest")
    receipt = parse_receipt(decode(raw))
    for field in ("candidateSha", "candidateDigest", "candidateImageId", "previousSha", "previousImageId"):
        need(receipt[field] == plan[field], "receipt-pin")
    need(DIGEST.fullmatch(plan["fallbackImage"]) and plan["candidateSha"] != plan["previousSha"] and
         {plan["candidateDigest"], plan["candidateImageId"]}.isdisjoint(
             {plan["fallbackImage"], plan["previousImageId"]}) and
         plan["previousImageId"] != plan["fallbackImage"], "image-identity")
    need(receipt["baselineMigrations"] == receipt["candidateMigrations"], "schema-change")
    return receipt


def require_current(plan, reason="approval-time"):
    need(plan["issued"] <= time.time() < plan["expires"], reason)


def validate(plan, raw):
    receipt = validate_scope(plan, raw)
    require_current(plan)
    return receipt


def authenticate(payload, signature, signers, principal, namespace):
    with tempfile.TemporaryFile() as sig:
        sig.write(signature.encode("ascii"))
        sig.seek(0)
        check = subprocess.run(["/usr/bin/ssh-keygen", "-Y", "verify", "-f", str(signers),
                                "-I", principal, "-n", namespace, "-s", f"/proc/self/fd/{sig.fileno()}"],
                               input=payload, pass_fds=(sig.fileno(),), capture_output=True, timeout=5)
    need(check.returncode == 0, "approval-signature")


def verify_envelope(packet, signers):
    """Authenticate for journal lookup. Admission and actions also require a current approval."""
    need(set(packet) == {"plan", "receipt", "signature"}, "envelope")
    authenticate(encode(packet["plan"]), packet["signature"], signers, "release-owner", NAMESPACE)
    return validate_scope(packet["plan"], base64.b64decode(packet["receipt"], validate=True))


def verify_outcome(packet, approval, signers):
    body = packet["outcome"]
    authenticate(encode(body), packet["signature"], signers, "release-worker", NAMESPACE + "-outcome")
    need(body["approval"] == approval and body["status"] in ("complete", "blocked"), "outcome-identity")
    return body


def evidence(plan, raw):
    need(digest(raw) == plan["releaseEvidenceSHA256"], "evidence-digest")
    proof = decode(raw)
    need(proof["receiptSHA256"] == plan["receiptSHA256"] and SHA.fullmatch(proof["workflowSha"]) and
         DIGEST.fullmatch(proof["archiveDigest"]) and proof["checksumSource"] in ("verify-log", "reviewed-summary")
         and all(type(proof[k]) is int and proof[k] > 0 for k in ("run", "attempt", "job", "artifact")),
         "evidence-binding")


def sign(payload, key, namespace):
    signed = subprocess.run(["/usr/bin/ssh-keygen", "-q", "-Y", "sign", "-f", str(key), "-n", namespace],
                            input=payload, stdout=subprocess.PIPE, check=True, timeout=60)
    return signed.stdout.decode()


def publish(destination, packet):
    envelope = encode(packet)
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as out:
        out.write(envelope)
        out.flush()
        os.fsync(out.fileno())
    os.replace(out.name, destination)


def submit(plan, raw, key, destination, approved):
    validate(plan, raw)
    payload = encode(plan)
    need(digest(payload) == approved, "approval-changed")
    publish(destination, dict(plan=plan, signature=sign(payload, key, NAMESPACE),
                              receipt=base64.b64encode(raw).decode()))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("plan", "receipt", "evidence", "key", "outbox"):
        parser.add_argument("--" + option, required=True, type=Path)
    args = parser.parse_args()
    scope = decode(args.plan.read_bytes())
    data = args.receipt.read_bytes()
    validate(scope, data)
    evidence(scope, args.evidence.read_bytes())
    print(json.dumps(scope, indent=2, sort_keys=True))
    approval = digest(encode(scope))
    need(input("Approve this exact deployment once? Type DEPLOY to sign: ") == "DEPLOY", "cancelled")
    submit(scope, data, args.key, args.outbox / "request.json", approval)
    print("Submitted", approval)
