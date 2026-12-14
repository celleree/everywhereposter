import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import zipfile

import fetch_receipt as fetch
from test_preflight import RECEIPT


class FetchTests(unittest.TestCase):
    def setUp(self):
        self.raw = json.dumps(RECEIPT).encode() + b"\n"
        self.checksum = hashlib.sha256(self.raw).hexdigest()
        self.inputs = dict(candidate_sha=RECEIPT["candidateSha"], candidate_digest=RECEIPT["candidateDigest"],
                           previous_sha=RECEIPT["previousSha"], previous_image_id=RECEIPT["previousImageId"])
        self.args = SimpleNamespace(run=12, attempt=2, workflow_sha="f" * 40, summary_sha256=None)
        repo = dict(full_name=fetch.REPO)
        self.run_data = dict(id=12, run_attempt=2, status="completed", conclusion="success", head_sha="f" * 40,
                             repository=repo, head_repository=repo, event="workflow_dispatch",
                             head_branch="main", path=fetch.WORKFLOW)
        self.job = dict(id=45, run_id=12, name="verify", status="completed", conclusion="success",
                        run_attempt=2, head_sha="f" * 40)
        self.responses = {"runs/12": self.run_data, "runs/12/attempts/2/jobs?per_page=100":
                          dict(total_count=1, jobs=[self.job])}
        self.package()

    def package(self, name=fetch.FILE, extra=False):
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as archive:
            archive.writestr(name, self.raw)
            if extra:
                archive.writestr("other", b"unexpected")
        blob = buf.getvalue()
        digest = hashlib.sha256(blob).hexdigest()
        self.artifact = dict(id=34, name=fetch.NAME, digest="sha256:" + digest, size_in_bytes=len(blob),
                             expired=False, workflow_run=dict(id=12, head_sha="f" * 40))
        self.responses["runs/12/artifacts?per_page=100"] = dict(total_count=1, artifacts=[self.artifact])
        self.responses["artifacts/34/zip"] = blob
        self.stamp = b"2026-12-13T22:57:31.6078171Z "
        self.line = self.stamp + self.checksum.encode() + b"  release-preflight-receipt.json\n"
        self.upload = (self.stamp + b"SHA256 digest of uploaded artifact zip is " + digest.encode() + b"\n" +
                       self.stamp + b"Artifact release-preflight-receipt.zip successfully finalized. Artifact ID 34\n")
        self.responses["jobs/45/logs"] = self.line + self.upload

    def fetch(self, change_attempt=False):
        def api(path):
            value = self.responses[path]
            if isinstance(value, bytes):
                return value
            result = json.dumps(value).encode()
            if change_attempt and path == "runs/12":
                self.run_data["run_attempt"] += 1
            return result
        with patch.object(fetch, "api", side_effect=api):
            return fetch.download(self.args, self.inputs)

    def test_actual_workflow_emits_the_same_checksum_in_summary_and_log(self):
        workflow = Path(__file__).resolve().parents[2] / ".github/workflows/release-preflight.yml"
        step = workflow.read_text().split("      - name: Record allowlisted readiness receipt\n")[1].split(
            "      - name:", 1)[0].split("run: |\n")[1]
        with tempfile.TemporaryDirectory() as folder:
            summary = Path(folder) / "summary"
            (Path(folder) / fetch.FILE).write_bytes(self.raw)
            line = subprocess.check_output(["bash", "-c", step],
                                           env={"RUNNER_TEMP": folder, "GITHUB_STEP_SUMMARY": str(summary)})
            self.assertTrue(summary.read_bytes().endswith(self.raw + line))
            self.assertEqual(self.stamp + line, self.line)
        raw, proof = self.fetch()
        self.assertEqual(raw, self.raw)
        self.assertEqual(proof["receiptSHA256"], self.checksum)
        self.assertEqual(proof["checksumSource"], "verify-log")

    def test_no_implicit_fallback_to_computed_checksum(self):
        self.responses["jobs/45/logs"] = self.upload
        with self.assertRaisesRegex(fetch.Stop, "summary-checksum-count"):
            self.fetch()
        self.args.summary_sha256 = self.checksum
        self.assertEqual(self.fetch()[1]["checksumSource"], "reviewed-summary")
        self.responses["jobs/45/logs"] = self.line + self.upload
        self.args.summary_sha256 = "0" * 64
        with self.assertRaisesRegex(fetch.Stop, "summary-conflict"):
            self.fetch()

    def test_disagreeing_or_ambiguous_evidence_stops(self):
        for table, key, value in [
            (self.run_data, "event", "pull_request"), (self.run_data, "head_branch", "feature"),
            (self.run_data, "path", "other"), (self.run_data, "conclusion", "failure"),
            (self.run_data, "run_attempt", 3), (self.job, "run_attempt", 1), (self.job, "name", "tests"),
            (self.job, "conclusion", "skipped"), (self.artifact, "expired", True),
            (self.artifact, "digest", "sha256:" + "b" * 64), (self.artifact["workflow_run"], "id", 11),
            (self.responses, "jobs/45/logs", self.line * 2 + self.upload),
            (self.responses, "jobs/45/logs", self.line + self.upload.replace(b"ID 34", b"ID 35")),
            (self.responses, "artifacts/34/zip", self.responses["artifacts/34/zip"] + b"X"),
            *((self.inputs, k, "wrong") for k in self.inputs),
        ]:
            with self.subTest(key=key), patch.dict(table, {key: value}), self.assertRaises(fetch.Stop):
                self.fetch()
        with self.assertRaisesRegex(fetch.Stop, "workflow-identity"):
            self.fetch(change_attempt=True)

    def test_archive_members_and_receipt_bytes(self):
        for name, extra in [("../receipt", False), (fetch.FILE, True)]:
            self.package(name, extra)
            with self.assertRaisesRegex(fetch.Stop, "archive-layout"):
                self.fetch()
        self.raw += b" "
        self.package()
        with self.assertRaisesRegex(fetch.Stop, "receipt-checksum"):
            self.fetch()
