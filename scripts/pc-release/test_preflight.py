import hashlib
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import preflight


APPLIED = preflight.BASELINE
NEXT = "20261209000000_feature"
APP = "a" * 64
DB = "b" * 64
APP_IMG = "sha256:" + "c" * 64
NEW_IMG = "sha256:" + "d" * 64
DIGEST = "sha256:" + "e" * 64
OLD = "0" * 40
NEW = "1" * 40
CHECKSUM = "2" * 64
NEXT_CHECKSUM = "3" * 64
RECEIPT = dict(candidateSha=NEW, previousSha=OLD, candidateImageId=NEW_IMG,
               previousImageId=APP_IMG, candidateDigest=DIGEST,
               baselineMigrations={APPLIED: CHECKSUM}, candidateMigrations={APPLIED: CHECKSUM, NEXT: NEXT_CHECKSUM},
               syntheticRecordsPreserved=True, previousClientCompatible=True, ownedResourcesRemoved=True)
SQL = f"postiz-db-local\tpostiz-user\tf\n{APPLIED}\t{CHECKSUM}\tt\tt\tf\t0"


class PreflightTests(unittest.TestCase):
    def test_receipt_has_to_match_the_reviewed_bytes(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "receipt.json"
            raw = json.dumps(RECEIPT).encode()
            path.write_bytes(raw)
            self.assertEqual(preflight.read_receipt(path, hashlib.sha256(raw).hexdigest()), RECEIPT)
            path.write_bytes(raw + b"\n")
            with self.assertRaisesRegex(preflight.Stop, "receipt-digest-mismatch"):
                preflight.read_receipt(path, hashlib.sha256(raw).hexdigest())
            raw = b'{"candidateSha":"one","candidateSha":"two"}'
            path.write_bytes(raw)
            with self.assertRaisesRegex(preflight.Stop, "receipt-duplicate-key"):
                preflight.read_receipt(path, hashlib.sha256(raw).hexdigest())

    def test_unverified_receipt_and_rewritten_history_stop(self):
        for patch_fields, reason in (({"ownedResourcesRemoved": False}, "receipt-verification-incomplete"),
                                     ({"candidateMigrations": {APPLIED: NEXT_CHECKSUM}}, "receipt-history-rewritten")):
            with self.subTest(reason=reason), self.assertRaisesRegex(preflight.Stop, reason):
                preflight.parse_receipt(RECEIPT | patch_fields)

    def test_applied_migrations_and_only_the_exact_pending_migration(self):
        self.assertEqual(preflight.pending_migrations(SQL, RECEIPT), {NEXT: NEXT_CHECKSUM})
        self.assertEqual(preflight.pending_migrations(SQL, RECEIPT | {"candidateMigrations": {APPLIED: CHECKSUM}}), {})
        for bad, reason in ((SQL.replace("\tf\n", "\tt\n"), "database-identity"),
                            (SQL[:-1] + "2", "migration-history-incomplete"),
                            (SQL.replace(CHECKSUM, NEXT_CHECKSUM), "migration-history-drift"),
                            (SQL + "\n" + SQL.splitlines()[1], "migration-history-identity"),
                            (SQL.splitlines()[0], "migration-history-drift")):
            with self.subTest(reason=reason), self.assertRaisesRegex(preflight.Stop, reason):
                preflight.pending_migrations(bad, RECEIPT)

    def test_real_process_needs_the_expected_guest(self):
        with patch.dict(preflight.os.environ, {"WSL_DISTRO_NAME": "Ubuntu"}):
            with self.assertRaisesRegex(preflight.Stop, "wrong-target"):
                preflight.target_boot()

    def test_host_volume_depends_on_the_path_and_mount(self):
        with patch.object(Path, "resolve", return_value=Path("/mnt/d")), patch.object(
                preflight, "run", return_value=r"/mnt/d 9p D:\x5c"):
            self.assertEqual(preflight.host_volume(Path("/mnt/d")), Path("/mnt/d"))
        with patch.object(Path, "resolve", return_value=Path("/mnt/d")), patch.object(
                preflight, "run", return_value="/mnt/d tmpfs tmpfs"):
            with self.assertRaisesRegex(preflight.Stop, "windows-volume-identity"):
                preflight.host_volume(Path("/mnt/d"))

    def test_disk_and_inode_floors(self):
        with patch.object(preflight.os, "statvfs", return_value=SimpleNamespace(f_bavail=3, f_frsize=100, f_favail=4)):
            self.assertEqual(preflight.capacity(Path("/"), 300, 4)["freeBytes"], 300)
            with self.assertRaisesRegex(preflight.Stop, "insufficient-disk-bytes"):
                preflight.capacity(Path("/"), 301)
            with self.assertRaisesRegex(preflight.Stop, "insufficient-linux-inodes"):
                preflight.capacity(Path("/"), 300, 5)

    def test_plan_detects_identity_drift_and_reports_import_only_when_needed(self):
        from contextlib import nullcontext
        args = SimpleNamespace(app_container=APP, database_container=DB, windows_volume=Path("/mnt/d"),
                               minimum_free_bytes=400, minimum_linux_inodes=20, receipt_sha256=CHECKSUM)
        root = Path("/home/ep-prod/docker")
        app = (APP, APP_IMG, "running", "2026-12-09T00:00:00Z", 0, "healthy", None, None)
        db = (DB, NEW_IMG, "running", "2026-12-08T00:00:00Z", 2, None, "epprod-live", "postiz-postgres")
        original = root, app, db
        restarted = root, (*app[:3], "2026-12-10T00:00:00Z", *app[4:]), db
        db_restarted = root, app, (*db[:4], db[4] + 1, *db[5:])

        for images, second, expected in ((NEW_IMG, original, "cached"), ("", original, "required"),
                                          ("", restarted, "target-drift"), ("", db_restarted, "target-drift")):
            with self.subTest(expected=expected):
                def docker(*command, data=None):
                    if command[0] == "exec":
                        self.assertEqual(command[2], DB)
                        self.assertIn(b"REPEATABLE READ READ ONLY", data)
                        return SQL
                    self.assertEqual(command, ("image", "ls", "-aq", "--no-trunc"))
                    return images
                with patch.object(preflight, "target_boot", return_value="boot"), patch.object(
                        preflight, "host_volume", return_value=args.windows_volume), patch.object(
                        preflight, "docker_connection", return_value=nullcontext((docker, lambda: None))), patch.object(
                        preflight, "snapshot", side_effect=(original, second)), patch.object(
                        preflight, "capacity", return_value={"freeBytes": 900}):
                    if expected == "target-drift":
                        with self.assertRaisesRegex(preflight.Stop, "target-drift"):
                            preflight.plan(args, RECEIPT)
                    else:
                        result = preflight.plan(args, RECEIPT)
                        self.assertEqual(result["dockerEngineID"], preflight.ENGINE_ID)
                        self.assertEqual(result["candidateImport"], expected)
                        self.assertEqual(result["pendingMigrations"], {NEXT: NEXT_CHECKSUM})
                        self.assertEqual(result["appGeneration"], {"startedAt": app[3], "restartCount": app[4]})
                        self.assertEqual(result["databaseGeneration"], {"startedAt": db[3], "restartCount": db[4]})


    def test_host_samples_must_agree_and_clear_both_capacity_checks(self):
        from contextlib import nullcontext
        args = SimpleNamespace(app_container=APP, database_container=DB, windows_volume=None,
                               minimum_free_bytes=400, minimum_linux_inodes=20, receipt_sha256=CHECKSUM)
        snap = (Path("/"), (APP, APP_IMG, "running", "app", 0), (DB, NEW_IMG, "running", "db", 0))
        sample = dict(volumeSHA256="a"*64, freeBytes=500)
        low = sample | dict(freeBytes=300)
        changed = sample | dict(volumeSHA256="b"*64)

        def docker(*cmd, **kwargs):
            return SQL if cmd[0] == "exec" else NEW_IMG

        for first, last in ((low, sample), (sample, low), (sample, changed), (sample, sample | dict(freeBytes=600))):
            with patch.object(preflight, "target_boot", return_value="boot"), patch.object(
                    preflight, "docker_connection", return_value=nullcontext((docker, lambda: None))), patch.object(
                    preflight, "snapshot", return_value=snap), patch.object(
                    preflight, "capacity", return_value={"freeBytes": 900}), patch.object(
                    preflight, "host_volume", side_effect=AssertionError):
                samples = iter((first, last))
                if last is changed or low in (first, last):
                    with self.assertRaisesRegex(preflight.Stop, "host-capacity"):
                        preflight.plan(args, RECEIPT, observe_windows=lambda: next(samples))
                else:
                    result = preflight.plan(args, RECEIPT, observe_windows=lambda: next(samples))
                    self.assertEqual(result["windowsCapacity"], {"freeBytes":500, "minimumBytes":400})
                    self.assertEqual(result["windowsVolume"], sample["volumeSHA256"])


if __name__ == "__main__":
    unittest.main()
