"""生产 worker 收到停止信号时保留在途处理，并阻止领取下一项任务。"""
from contextlib import ExitStack
from io import StringIO
from pathlib import Path
import signal
import tempfile
from unittest.mock import patch

from django.test import SimpleTestCase, TransactionTestCase, override_settings

from studio import worker
from studio.management.commands.runworker import Command
from studio.tests_provider import FakeSession
from studio.tests_worker import WorkerFixture


class WorkerGracefulStopTests(SimpleTestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.runtime = self.stack.enter_context(tempfile.TemporaryDirectory())
        self.stack.enter_context(override_settings(RUNTIME_DIR=self.runtime))
        module = "studio.management.commands.runworker."
        self.stack.enter_context(patch(module + "maintenance_if_due", return_value=False))
        self.close_connections = self.stack.enter_context(patch(module + "close_old_connections"))
        self.recover = self.stack.enter_context(patch(module + "recover_stale_jobs", return_value={"recovered": 0, "expired": 0}))
        self.process = self.stack.enter_context(patch(module + "process_once"))
        self.original_handler = object()
        self.stack.enter_context(patch(module + "signal.getsignal", return_value=self.original_handler))
        self.handlers = []
        self.install = self.stack.enter_context(patch(module + "signal.signal", side_effect=lambda sig, handler: self.handlers.append((sig, handler))))
        self.output = StringIO()
        self.command = Command(stdout=self.output)

    def request_term(self):
        self.handlers[0][1](signal.SIGTERM, None)

    def run_worker(self):
        self.command.handle(once=False, poll=.1)

    def assert_handler_restored(self):
        self.assertEqual(self.handlers[-1], (signal.SIGTERM, self.original_handler))

    def test_sigterm_during_processing_finishes_current_write_without_next_claim(self):
        events = []

        def in_flight():
            events.append("request_sent")
            self.request_term()
            events.append("result_saved")
            return True

        self.process.side_effect = in_flight
        self.run_worker()
        self.assertEqual(events, ["request_sent", "result_saved"])
        self.process.assert_called_once()
        self.recover.assert_called_once()
        self.assert_handler_restored()

    def test_sigterm_during_recovery_prevents_new_claim(self):
        def recovering(**_kwargs):
            self.request_term()
            return {"recovered": 0, "expired": 0}

        self.recover.side_effect = recovering
        self.run_worker()
        self.process.assert_not_called()
        self.assert_handler_restored()

    def test_exception_restores_previous_process_handler(self):
        self.process.side_effect = RuntimeError("isolated worker failure")
        with self.assertRaisesMessage(RuntimeError, "isolated worker failure"):
            self.run_worker()
        self.assert_handler_restored()
        self.assertGreaterEqual(self.close_connections.call_count, 2)

    def test_local_stop_file_still_prevents_work(self):
        (Path(self.runtime) / "worker-stop.request").touch()
        self.run_worker()
        self.recover.assert_not_called()
        self.process.assert_not_called()
        self.assert_handler_restored()


class WorkerRecoveryGracefulStopTests(WorkerFixture, TransactionTestCase):
    """Run the actual recovery loop, checkpoint IO, and ledger settlement in the test DB."""

    # Real recovery/command boundaries close connections, so no outer test atomic.

    def recoverable_pair(self):
        self.tenant.concurrency_limit = 2
        self.tenant.save(update_fields=["concurrency_limit"])
        jobs = []
        for _ in range(2):
            job = self.job()
            session = FakeSession(self.response())
            with patch("studio.provider.requests.Session", return_value=session):
                with patch("studio.worker.billing.settle_job", side_effect=RuntimeError("interrupted settlement")):
                    worker.process_once()
            job.refresh_from_db()
            self.assertEqual(job.status, "unknown")
            self.assertEqual(len(session.calls), 1)
            self.stale(job)
            jobs.append(job)
        return jobs

    def assert_current_recovery_finishes_then_stops(self, stop_kind):
        first, second = self.recoverable_pair()
        second.refresh_from_db()
        original_second_lease = second.lease_token
        original_handler = object()
        handlers = []
        resume = worker.ImageProvider.resume
        runtime = self.root.parent

        def stop_then_resume(provider, checkpoint_dir):
            if stop_kind == "signal":
                handlers[0][1](signal.SIGTERM, None)
            else:
                (runtime / "worker-stop.request").touch()
            return resume(provider, checkpoint_dir)

        module = "studio.management.commands.runworker."
        with ExitStack() as stack:
            stack.enter_context(override_settings(RUNTIME_DIR=runtime))
            stack.enter_context(patch(module + "maintenance_if_due", return_value=False))
            stack.enter_context(patch(module + "signal.getsignal", return_value=original_handler))
            stack.enter_context(patch(module + "signal.signal", side_effect=lambda sig, handler: handlers.append((sig, handler))))
            next_claim = stack.enter_context(patch(module + "process_once"))
            network = stack.enter_context(patch("studio.provider.requests.Session", side_effect=AssertionError("Recovery must not POST")))
            resume_call = stack.enter_context(patch.object(worker.ImageProvider, "resume", autospec=True, side_effect=stop_then_resume))
            Command(stdout=StringIO()).handle(once=False, poll=.1)
            next_claim.assert_not_called()
            network.assert_not_called()
            self.assertEqual(resume_call.call_count, 1)

        first.refresh_from_db()
        second.refresh_from_db()
        self.assertEqual(first.status, "succeeded")
        self.assertTrue(Path(first.output.path).is_file())
        self.assertEqual(second.status, "unknown")
        self.assertEqual(second.lease_token, original_second_lease)
        self.assertFalse(second.output)
        wallet = self.wallet()
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (90, 5, 5))
        self.assertEqual(handlers[-1], (signal.SIGTERM, original_handler))

    def test_sigterm_finishes_current_real_recovery_without_claiming_next(self):
        self.assert_current_recovery_finishes_then_stops("signal")

    def test_stop_file_finishes_current_real_recovery_without_claiming_next(self):
        self.assert_current_recovery_finishes_then_stops("file")

    def test_default_recovery_call_still_finishes_all_candidates(self):
        first, second = self.recoverable_pair()
        with patch("studio.provider.requests.Session", side_effect=AssertionError("Recovery must not POST")) as network:
            stats = worker.recover_stale_jobs()
        network.assert_not_called()
        first.refresh_from_db()
        second.refresh_from_db()
        self.assertEqual((first.status, second.status), ("succeeded", "succeeded"))
        self.assertEqual((stats["checked"], stats["recovered"]), (2, 2))
        wallet = self.wallet()
        self.assertEqual((wallet.available, wallet.reserved, wallet.consumed), (90, 0, 10))
