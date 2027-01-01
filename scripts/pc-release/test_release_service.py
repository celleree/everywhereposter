import copy
import errno
import fcntl
import hmac
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import approval
import release_service as service
from preflight import Stop
from test_preflight import APP, DB, RECEIPT


def scope(receipt, raw):
    return dict(target=approval.TARGET, engine=approval.ENGINE_ID,
                boot="11111111-2222-3333-4444-555555555555", registration="66666666-7777-8888-9999-aaaaaaaaaaaa",
                volumeSHA256="d"*64,
                app=APP, database=DB, appStarted="2026-01-01T01:00:00Z", databaseStarted="2026-01-01T00:00:00Z",
                minimumBytes=17179869184, minimumInodes=1000000, reopen=True,
                issued=int(time.time()), expires=int(time.time())+900, fallbackImage="sha256:"+"f"*64,
                actionsSHA256="1"*64, releaseEvidenceSHA256="2"*64, receiptSHA256=approval.digest(raw),
                **{k:receipt[k] for k in ("candidateSha","candidateDigest","candidateImageId","previousSha","previousImageId")})


def keypair(folder):
    key = folder / "fixture"
    subprocess.run(["/usr/bin/ssh-keygen","-q","-t","ed25519","-N","","-f",str(key)], check=True)
    (folder / "allowed").write_text("release-owner " + key.with_suffix(".pub").read_text())
    return key


def initial(folder, plan):
    (folder / "journal.json").write_bytes(approval.encode(dict(approval=None, used=[], status="ready",
                                                               currentImage=plan["previousImageId"])))


def result(request, archive):
    return dict(approval=request["approval"], boot=request["plan"]["boot"], nonce=request["nonce"],
                stage=request["stage"], settled=True, checks=service.GATES[request["stage"]].split(),
                proof=approval.digest(approval.encode(request)), archive=archive)


class Crash(BaseException):
    pass


class WorkerTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.key = keypair(self.root)
        self.receipt = RECEIPT | {"candidateMigrations": RECEIPT["baselineMigrations"]}
        self.raw = approval.encode(self.receipt)
        self.plan = scope(self.receipt, self.raw)
        initial(self.root, self.plan)
        self.sign()
        self.actions = []
        self.effects = {}
        self.interrupt = self.reject = None

    def sign(self):
        approval.submit(self.plan, self.raw, self.key, self.root/"request.json", approval.digest(approval.encode(self.plan)))
        self.packet = approval.decode((self.root/"request.json").read_bytes())

    def call(self, request):
        stage, nonce = request["stage"], request["nonce"]
        if request["mode"] == "check":
            return {} if stage == self.reject else dict(ready=nonce)
        if request["mode"] == "perform":
            self.actions.append(stage)
            if self.interrupt == ("before", stage):
                raise Crash
            self.effects[stage] = nonce
            if self.interrupt == ("after", stage):
                raise Crash
            return dict(accepted=nonce)
        self.assertEqual(request["mode"], "reconcile")
        if self.effects.get(stage) != nonce:
            return {}
        return result(request, "9"*64 if "backup" in self.effects else None)

    def worker(self, call=None, guard=lambda plan: None):
        return service.process(self.packet, self.root, self.root/"allowed", guard, lambda p,r:None, call or self.call)

    def test_one_signature_and_no_replay(self):
        self.assertEqual(self.worker(), "publishing-open")
        self.assertEqual(self.worker(), "already-complete")
        self.assertEqual(self.actions, list(service.GATES))
        self.plan["reopen"] = False
        self.sign()
        with self.assertRaisesRegex(Stop,"prior-release"):
            self.worker()

    def test_no_reopen_when_excluded(self):
        self.plan["reopen"] = False
        self.sign()
        self.assertEqual(self.worker(), "publishing-held")
        self.assertNotIn("reopen", self.actions)

    def test_approval_cannot_be_retargeted(self):
        valid = self.packet
        for name in self.plan:
            self.packet = copy.deepcopy(valid)
            self.packet["plan"][name] = "replacement"
            with self.subTest(name=name), self.assertRaisesRegex(Stop,"approval-signature"):
                self.worker()
        self.packet = valid
        self.packet["receipt"] = "e30="
        with self.assertRaisesRegex(Stop,"receipt-digest"):
            self.worker()
        self.assertEqual(self.actions, [])

    def test_decline_unapproved_fields_schema_or_expiry(self):
        for change in (dict(command="run"), dict(expires=self.plan["issued"]), dict(minimumBytes=0),
                       dict(target="other"), dict(engine="other"), dict(reopen=1)):
            with self.subTest(change=change), self.assertRaises(Stop):
                approval.validate(self.plan | change,self.raw)
        changed = approval.encode(RECEIPT)
        with self.assertRaisesRegex(Stop, "schema-change"):
            approval.validate(self.plan | dict(receiptSHA256=approval.digest(changed)), changed)

    def test_exclusive_and_missing_state(self):
        lock = os.open(self.root, os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.assertRaises(BlockingIOError):
                self.worker()
        finally:
            os.close(lock)
        (self.root/"journal.json").rename(self.root/"preserved")
        with self.assertRaises(FileNotFoundError):
            self.worker()
        self.assertEqual(self.actions, [])

    def test_host_must_be_current_authenticated_and_sufficient(self):
        key = os.urandom(32)
        nonce = "b"*64
        def sample(age=0, free=2**36, registration=None, challenge=nonce, volume="d"*64):
            msg = f'ep-running-d-v2|{registration or self.plan["registration"]}|{volume}|{challenge}|{int(time.time())-age}|{free}'.encode()
            return msg + b"|" + hmac.digest(key,msg,"sha256").hex().encode()
        service.host(self.plan,sample(),key,nonce)
        for raw in (sample(6),sample(-20),sample(free=1),sample(registration="other"),sample()+b"x",
                    sample(challenge="e"*64),sample(volume="f"*64)):
            with self.assertRaises(Stop):
                service.host(self.plan,raw,key,nonce)

    def test_generation_and_pending_ledger_stop(self):
        info = dict(boot=self.plan["boot"],pendingMigrations={},
                    appGeneration=dict(startedAt=self.plan["appStarted"],restartCount=0),
                    databaseGeneration=dict(startedAt=self.plan["databaseStarted"],restartCount=0))
        for change in (dict(boot="new"),dict(pendingMigrations={"new":"other"}),
                       dict(databaseGeneration={}),dict(appGeneration={})):
            with patch.object(service.preflight,"plan",return_value=info|change), self.assertRaisesRegex(Stop,"guest-drift"):
                service.inspect_guest(self.plan,self.receipt)

    def test_block_on_failed_gate_even_after_restart(self):
        self.reject = "health"
        with self.assertRaisesRegex(Stop,"prerequisite"):
            self.worker()
        self.reject = None
        with self.assertRaisesRegex(Stop,"release-blocked"):
            self.worker()
        self.assertEqual(self.actions[-1], "start")

    def test_failed_block_write_never_reports_or_resumes(self):
        original_save = service.save
        def full_disk(root, lock, state, *args):
            if state["status"] == "blocked":
                raise OSError(errno.ENOSPC, "fixture disk full")
            original_save(root, lock, state, *args)
        def bad_observation(request):
            if (request["stage"], request["mode"]) == ("hold", "reconcile"):
                return {}
            return self.call(request)
        def notify(state, plan):
            service.report(state, plan, self.root, self.key)
        with patch.object(service, "save", side_effect=full_disk), self.assertRaises(OSError) as failure:
            service.process(self.packet, self.root, self.root/"allowed", lambda p:None, lambda p,r:None,
                            bad_observation, notify)
        self.assertEqual(failure.exception.errno, errno.ENOSPC)
        self.assertEqual(list(self.root.glob("*.result.json")), [])
        with self.assertRaisesRegex(Stop, "unresolved-journal"):
            self.worker()
        self.assertEqual(self.actions, ["prepare", "hold"])
        preserved = approval.decode((self.root/"unresolved.json").read_bytes())
        self.assertEqual(preserved["intent"]["stage"], "hold")

    def test_read_only_journal_stops_retries_on_independent_runtime_storage(self):
        runtime_stop = self.root/"runtime.stop"
        self.reject = "drain"
        original = service.save
        def save(root, lock, state):
            if state["status"] == "blocked":
                raise OSError(errno.EROFS, "fixture read only")
            original(root, lock, state)
        def run():
            return service.process(self.packet, self.root, self.root/"allowed", lambda p:None, lambda p,r:None,
                                   self.call, self.fail, runtime_stop=runtime_stop)
        with patch.object(service, "save", side_effect=save), patch("os.rename", side_effect=OSError(errno.EROFS, "")):
            with self.assertRaises(OSError):
                run()
        self.assertTrue(runtime_stop.is_dir())
        self.reject = None
        with self.assertRaisesRegex(Stop, "unresolved-journal"):
            run()
        self.assertEqual(self.actions, ["prepare", "hold"])

    def test_restore_must_prove_the_exact_backup(self):
        def mismatch(r):
            response = self.call(r)
            if r["stage"] == "restore" and r["mode"] == "reconcile":
                response["archive"] = "1"*64
            return response
        with self.assertRaisesRegex(Stop,"archive-drift"):
            self.worker(mismatch)
        self.assertNotIn("start",self.actions)

    def test_interruption_uses_observation_only(self):
        self.interrupt = ("after","start")
        with self.assertRaises(Crash):
            self.worker()
        self.assertEqual(self.worker(),"publishing-open")
        self.assertEqual(self.actions,list(service.GATES))

    def test_unknown_effect_never_repeats(self):
        self.interrupt = ("before","reopen")
        with self.assertRaises(Crash):
            self.worker()
        with self.assertRaisesRegex(Stop,"action-evidence"):
            self.worker()
        self.assertEqual(self.actions.count("reopen"),1)
        self.assertNotIn("final",self.effects)

    def test_reconcile_every_interruption_without_duplicate_dispatch(self):
        for position, stage in enumerate(service.GATES):
            for when in ("before", "after"):
                with self.subTest(stage=stage, when=when), tempfile.TemporaryDirectory() as temp:
                    root = Path(temp)
                    initial(root, self.plan)
                    self.actions.clear()
                    self.effects.clear()
                    self.interrupt = (when, stage)

                    def run():
                        return service.process(self.packet, root, self.root/"allowed",
                                               lambda p: None, lambda p,r: None, self.call)
                    with self.assertRaises(Crash):
                        run()
                    if when == "after":
                        self.assertEqual(run(), "publishing-open")
                        self.assertEqual(self.actions, list(service.GATES))
                    else:
                        with self.assertRaisesRegex(Stop, "action-evidence"):
                            run()
                        self.assertEqual(self.actions, list(service.GATES)[:position+1])

    def test_signer_binds_verified_receipt_to_run(self):
        proof = dict(receiptSHA256=self.plan["receiptSHA256"], workflowSha="f"*40, archiveDigest="sha256:"+"0"*64,
                     checksumSource="verify-log",run=1,attempt=1,job=2,artifact=3)
        data = approval.encode(proof)
        plan = self.plan | dict(releaseEvidenceSHA256=approval.digest(data))
        approval.evidence(plan,data)
        with self.assertRaisesRegex(Stop,"evidence-digest"):
            approval.evidence(plan,data+b" ")
        with self.assertRaisesRegex(Stop,"evidence-binding"):
            approval.evidence(plan | dict(receiptSHA256="1"*64), data)

    def test_changed_boot_before_dispatch_blocks_the_release(self):
        def guard(plan):
            if self.actions == ["prepare","hold"]:
                raise Stop("boot-drift")
        with self.assertRaisesRegex(Stop,"boot-drift"):
            self.worker(guard=guard)
        with self.assertRaisesRegex(Stop,"release-blocked"):
            self.worker()
        self.assertEqual(self.actions,["prepare","hold"])

    def test_reject_corrupt_prior_receipts(self):
        self.interrupt = ("after", "health")
        with self.assertRaises(Crash):
            self.worker()
        path = self.root/"journal.json"
        journal = approval.decode(path.read_bytes())
        journal["completed"]["backup"]["archive"] = "8"*64
        path.write_bytes(approval.encode(journal))
        with self.assertRaisesRegex(Stop,"archive-drift"):
            self.worker()
        self.assertNotIn("routes", self.actions)

    def test_wrong_proof_or_inflight_child_prevents_advancement(self):
        for mutation in (dict(settled=False),dict(checks=[]),dict(nonce="0"*64),dict(boot="wrong")):
            r = dict(approval="0"*64, plan=self.plan, stage="hold", nonce="1"*64)
            with self.subTest(mutation=mutation), self.assertRaisesRegex(Stop,"action-evidence"):
                service.validate_result(result(r,None)|mutation, r["approval"],self.plan,r,None)

    def test_terminal_retry_syncs_renamed_journal_before_notifying(self):
        fsync = os.fsync
        for status in ("blocked", "complete"):
            with self.subTest(status=status), tempfile.TemporaryDirectory() as folder:
                root = Path(folder)
                initial(root, self.plan)
                self.actions.clear()
                self.effects.clear()
                self.reject = "hold" if status == "blocked" else None
                notices = []
                def run(call):
                    return service.process(self.packet, root, self.root/"allowed", lambda p:None, lambda p,r:None,
                                           call, lambda s,p:notices.append(s["status"]))
                def interrupt(fd):
                    if stat.S_ISDIR(os.fstat(fd).st_mode):
                        if approval.decode((root/"journal.json").read_bytes())["status"] == status:
                            raise Crash
                    fsync(fd)
                with patch("os.fsync", side_effect=interrupt), self.assertRaises(Crash):
                    run(self.call)
                with patch("os.fsync", side_effect=OSError(errno.EIO, "fixture sync")), self.assertRaises(OSError):
                    run(self.fail)
                self.assertEqual(notices, [])
                if status == "complete":
                    self.assertEqual(run(self.fail), "already-complete")
                else:
                    with self.assertRaisesRegex(Stop, "release-blocked"):
                        run(self.fail)
                self.assertEqual(notices, [status])

    def test_result_recovery_never_repeats_deployment(self):
        folder = self.root / "worker"
        folder.mkdir()
        worker_key = keypair(folder)
        signers = folder / "allowed"
        signers.write_text("release-worker " + worker_key.with_suffix(".pub").read_text())

        def run(notify):
            return service.process(self.packet, self.root, self.root/"allowed", lambda p:None, lambda p,r:None,
                                   self.call, notify)
        with self.assertRaises(OSError):
            run(lambda s,p:service.report(s,p,self.root/"missing",worker_key))
        with patch("time.time", return_value=self.plan["expires"] + 1):
            def deliver(state, plan):
                service.report(state, plan, self.root, worker_key)
            self.assertEqual(run(deliver), "already-complete")
            path = next(self.root.glob("*.result.json"))
            saved = path.read_bytes()
            path.rename(self.root/"lost")
            self.assertEqual(run(deliver), "already-complete")
            self.assertEqual(path.read_bytes(), saved)
            with patch.object(service, "publish", side_effect=AssertionError("duplicate publication")):
                self.assertEqual(run(deliver), "already-complete")
            path.write_bytes(b"conflicting outcome")
            with self.assertRaisesRegex(Stop, "outcome-drift"):
                run(deliver)
            self.assertEqual(path.read_bytes(), b"conflicting outcome")
        self.assertEqual(self.actions,list(service.GATES))
        pin = approval.digest(approval.encode(self.plan))
        envelope = approval.decode(saved)
        body = approval.verify_outcome(envelope,pin,signers)
        self.assertEqual(body["status"], "complete")
        self.assertEqual(body["publishing"], "open")
        self.assertEqual(set(body["proofs"]), set(service.GATES))
        self.assertEqual(body["backup"], "9"*64)
        with self.assertRaisesRegex(Stop,"outcome-identity"):
            approval.verify_outcome(envelope, "0"*64, signers)
        body["image"] = "other"
        with self.assertRaisesRegex(Stop,"approval-signature"):
            approval.verify_outcome(envelope,pin,signers)

    def test_expired_request_cannot_reserve_a_release(self):
        journal = self.root/"journal.json"
        before = journal.read_bytes()
        with patch("time.time", return_value=self.plan["expires"]):
            with self.assertRaisesRegex(Stop, "approval-time"):
                self.sign()
            with self.assertRaisesRegex(Stop, "approval-time"):
                self.worker()
        self.assertEqual(journal.read_bytes(), before)
        self.assertEqual(self.actions, [])

    def test_expired_intent_reports_blocked_without_adapter_access(self):
        self.interrupt = ("after", "start")
        with self.assertRaises(Crash):
            self.worker()
        def retry():
            return service.process(self.packet, self.root, self.root/"allowed", self.fail, self.fail, self.fail,
                                   lambda s,p:service.report(s,p,self.root,self.key))
        with patch("time.time", return_value=self.plan["expires"] + 1):
            with self.assertRaisesRegex(Stop, "approval-expired"):
                retry()
            with self.assertRaisesRegex(Stop, "release-blocked"):
                retry()
        pin = approval.digest(approval.encode(self.plan))
        envelope = approval.decode((self.root/(pin+".result.json")).read_bytes())
        signers = self.root/"results"
        signers.write_text("release-worker " + self.key.with_suffix(".pub").read_text())
        body = approval.verify_outcome(envelope, pin, signers)
        self.assertEqual((body["status"], body["failedStage"], body["publishing"]), ("blocked", "start", "unknown"))
        self.assertNotIn("start", body["proofs"])
        self.assertEqual(self.actions.count("start"), 1)

    def test_interrupted_archive_publication_can_retry(self):
        previous = self.packet
        with self.assertRaises(OSError):
            service.process(previous, self.root, self.root/"allowed", lambda p:None, lambda p,r:None,
                            self.call, lambda s,p:service.report(s,p,self.root/"missing",self.key))
        journal = self.root/"journal.json"
        before = journal.read_bytes()
        archive = self.root/(approval.decode(before)["approval"]+".json")
        receipt = self.receipt | dict(previousSha=self.plan["candidateSha"], previousImageId=self.plan["candidateImageId"],
                                      candidateSha="2"*40, candidateImageId="sha256:"+"3"*64, candidateDigest="sha256:"+"4"*64)
        self.raw = approval.encode(receipt)
        self.plan = scope(receipt, self.raw)
        self.sign()
        self.actions.clear()
        self.effects.clear()
        with patch("os.replace", side_effect=Crash), self.assertRaises(Crash):
            self.worker()
        self.assertFalse(archive.exists())
        self.assertEqual(journal.read_bytes(), before)
        self.assertEqual(self.actions, [])
        replace = os.replace
        def crash_before_successor(src, dst):
            if dst == journal:
                raise Crash
            replace(src, dst)
        with patch("os.replace", side_effect=crash_before_successor), self.assertRaises(Crash):
            self.worker()
        self.assertEqual(archive.read_bytes(), before)
        self.assertEqual(service.process(previous, self.root, self.root/"allowed", self.fail, self.fail, self.fail,
                                         lambda s,p:service.report(s,p,self.root,self.key)), "already-complete")
        self.assertTrue((self.root/(archive.stem+".result.json")).is_file())
        self.assertEqual(journal.read_bytes(), before)
        self.assertEqual(self.worker(), "publishing-open")
        self.assertEqual(archive.read_bytes(), before)
        self.assertEqual(self.actions, list(service.GATES))

    def test_failing_gate_returns_only_verified_progress(self):
        self.reject = "start"
        def notify(state,plan):
            service.report(state,plan,self.root,self.key)
        with self.assertRaisesRegex(Stop,"prerequisite"):
            service.process(self.packet,self.root,self.root/"allowed",lambda p:None,lambda p,r:None,self.call,notify)
        outcome = approval.decode(next(self.root.glob("*.result.json")).read_bytes())["outcome"]
        self.assertEqual(outcome["failedStage"],"start")
        self.assertEqual(outcome["status"],"blocked")
        self.assertEqual(outcome["publishing"],"unknown")
        self.assertIsNone(outcome["image"])
        self.assertNotIn("start",outcome["proofs"])
