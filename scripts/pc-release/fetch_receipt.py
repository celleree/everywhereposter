"""Verify an exact preflight attempt on the release owner's machine, before guest access."""

import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from preflight import HEX, LIMIT, SHA, Stop, need, parse_receipt, unique_keys

REPO = "celleree/everywhereposter"
NAME = "release-preflight-receipt"
FILE = NAME + ".json"
WORKFLOW = ".github/workflows/release-preflight.yml"
STAMP = rb"(?m)^\d{4}-\d\d-\d\dT[0-9:.]+Z "


def api(path):
    result = subprocess.run(["/usr/bin/gh", "api", "--hostname", "github.com", f"repos/{REPO}/actions/{path}"],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30)
    need(result.returncode == 0, "github-read")
    return result.stdout


def metadata(path):
    return json.loads(api(path), object_pairs_hook=unique_keys)


def successful(item):
    return item["status"] == "completed" and item["conclusion"] == "success"


def check_run(args):
    run = metadata(f"runs/{args.run}")
    need(run["id"] == args.run and run["run_attempt"] == args.attempt and successful(run) and
         run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPO and
         run["head_branch"] == "main" and run["event"] == "workflow_dispatch" and
         run["path"] == WORKFLOW and run["head_sha"] == args.workflow_sha, "workflow-identity")


def download(args, inputs):
    need(args.run > 0 and args.attempt > 0 and SHA.fullmatch(args.workflow_sha), "release-identity")
    check_run(args)
    page = metadata(f"runs/{args.run}/attempts/{args.attempt}/jobs?per_page=100")
    jobs = [j for j in page["jobs"] if j["name"] == "verify"]
    need(page["total_count"] == len(page["jobs"]) and len(jobs) == 1, "verify-job-count")
    job = jobs[0]
    need(job["run_id"] == args.run and job["run_attempt"] == args.attempt and successful(job)
         and job["head_sha"] == args.workflow_sha, "verify-job-identity")
    logs = api(f"jobs/{job['id']}/logs")
    lines = re.findall(STAMP + rb"([0-9a-f]{64})  release-preflight-receipt\.json\r?$", logs)
    # Older workflows wrote the checksum only to the human-readable summary.
    if args.summary_sha256 is not None:
        need(HEX.fullmatch(args.summary_sha256) and (not lines or lines == [args.summary_sha256.encode()]),
             "summary-conflict")
        lines = [args.summary_sha256.encode()]
    need(len(lines) == 1, "summary-checksum-count")
    digest = lines[0].decode()
    page = metadata(f"runs/{args.run}/artifacts?per_page=100")
    artifacts = [a for a in page["artifacts"] if a["name"] == NAME]
    need(page["total_count"] == len(page["artifacts"]) and len(artifacts) == 1, "artifact-count")
    artifact = artifacts[0]
    owner = artifact["workflow_run"]
    need(artifact["expired"] is False and 0 < artifact["size_in_bytes"] <= LIMIT and
         owner["id"] == args.run and owner["head_sha"] == args.workflow_sha, "artifact-identity")
    # Artifacts are listed per run, so independently match the upload in this attempt.
    uploads = re.findall(STAMP + rb"SHA256 digest of uploaded artifact zip is ([0-9a-f]{64})\r?$", logs)
    ids = re.findall(STAMP + rb"Artifact release-preflight-receipt\.zip successfully finalized\. Artifact ID (\d+)\r?$", logs)
    need(ids == [str(artifact["id"]).encode()] and len(uploads) == 1 and
         "sha256:" + uploads[0].decode() == artifact["digest"], "artifact-attempt")
    archive = api(f"artifacts/{artifact['id']}/zip")
    need(len(archive) == artifact["size_in_bytes"] and
         "sha256:" + hashlib.sha256(archive).hexdigest() == artifact["digest"], "archive-digest")
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        need(z.namelist() == [FILE] and 0 < z.getinfo(FILE).file_size <= LIMIT, "archive-layout")
        raw = z.read(FILE)
    need(hashlib.sha256(raw).hexdigest() == digest, "receipt-checksum")
    receipt = parse_receipt(json.loads(raw, object_pairs_hook=unique_keys))
    need(inputs == dict(candidate_sha=receipt["candidateSha"], candidate_digest=receipt["candidateDigest"],
                        previous_sha=receipt["previousSha"], previous_image_id=receipt["previousImageId"]),
         "release-inputs")
    check_run(args)
    return raw, dict(run=args.run, attempt=args.attempt, workflowSha=args.workflow_sha, job=job["id"],
                     artifact=artifact["id"], archiveDigest=artifact["digest"], receiptSHA256=digest,
                     checksumSource="reviewed-summary" if args.summary_sha256 else "verify-log")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run", type=int, required=True)
    parser.add_argument("--attempt", type=int, required=True)
    parser.add_argument("--workflow-sha", required=True)
    parser.add_argument("--inputs", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--summary-sha256", help="Independently reviewed summary value for a legacy run")
    args = parser.parse_args()
    try:
        raw, proof = download(args, json.loads(args.inputs.read_bytes(), object_pairs_hook=unique_keys))
        args.output.mkdir(mode=0o700)
        for name, data in ((FILE, raw), ("evidence.json", (json.dumps(proof) + "\n").encode())):
            with os.fdopen(os.open(args.output / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as out:
                out.write(data)
        print(json.dumps({"status": "receipt-verified", **proof}))
        return 0
    except (Stop, OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError, zipfile.BadZipFile) as error:
        print(json.dumps({"status": "stop", "reason": str(error) if isinstance(error, Stop) else "receipt-input-or-io"}),
              file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
