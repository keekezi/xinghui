import io
import json
import os
import signal
import threading
import time
from contextlib import contextmanager
from pathlib import Path

from django.conf import settings
from django.core.management import call_command
from django.core.management.base import BaseCommand, CommandError
from django.db import close_old_connections

from studio.provider import atomic_write
from studio.worker import process_once, recover_stale_jobs


@contextmanager
def _maintenance_lock(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+b") as handle:
        if handle.tell() == 0:
            handle.write(b"0")
            handle.flush()
        handle.seek(0)
        try:
            if os.name == "nt":
                import msvcrt
                msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            yield False
            return
        try:
            yield True
        finally:
            handle.seek(0)
            if os.name == "nt":
                msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)


def maintenance_if_due():
    """同一存储根的多个 worker 共用文件锁和成功时间；启动时及每 24 小时清理。"""
    runtime = Path(settings.PRIVATE_STORAGE_ROOT).resolve().parent
    state_path = runtime / "worker-maintenance.json"
    with _maintenance_lock(runtime / "worker-maintenance.lock") as locked:
        if not locked:
            return False
        now = time.time()
        try:
            state = json.loads(state_path.read_text(encoding="utf-8")) if state_path.exists() else {}
            last_success = float(state.get("last_success", 0))
            last_attempt = float(state.get("last_attempt", 0))
        except (OSError, ValueError, TypeError):
            state, last_success, last_attempt = {}, 0, 0
        if 0 <= now - last_success < 86400 or 0 <= now - last_attempt < 300:
            return False
        state["last_attempt"] = now
        atomic_write(state_path, json.dumps(state).encode("utf-8"))
        try:
            call_command("purge_expired_assets", stdout=io.StringIO(), stderr=io.StringIO())
            call_command("purge_expired_uploads", stdout=io.StringIO(), stderr=io.StringIO())
        except Exception:
            # 维护错误不包含供应商正文，不阻塞队列；五分钟后可重试。
            return False
        state["last_success"] = time.time()
        atomic_write(state_path, json.dumps(state).encode("utf-8"))
        return True


class Command(BaseCommand):
    help = "运行数据库修图队列；已派发超时不会自动重新生成"

    def add_arguments(self, parser):
        parser.add_argument("--once", action="store_true", help="恢复并处理至多一项后退出")
        parser.add_argument("--poll", type=float, default=2, help="空闲轮询间隔，默认 2 秒")

    def handle(self, *args, **options):
        interval = options["poll"]
        if interval < 0.1 or interval > 60:
            raise CommandError("--poll 必须介于 0.1 与 60 秒")
        stop_request = Path(settings.RUNTIME_DIR) / "worker-stop.request"
        stop_after_current = False

        def request_graceful_stop(_signum, _frame):
            # systemd 的 SIGTERM 只停止领取，不能中断已派发的付费请求和结果落盘。
            nonlocal stop_after_current
            stop_after_current = True

        def should_stop():
            return stop_after_current or stop_request.exists()

        previous_sigterm = None
        handle_sigterm = threading.current_thread() is threading.main_thread()
        if handle_sigterm:
            previous_sigterm = signal.getsignal(signal.SIGTERM)
            signal.signal(signal.SIGTERM, request_graceful_stop)
        self.stdout.write("修图任务 worker 已启动")
        try:
            while True:
                if should_stop():
                    self.stdout.write("收到停止请求，worker 已正常退出")
                    return
                close_old_connections()
                if not options["once"] and maintenance_if_due():
                    self.stdout.write("照片保留期限清理已完成")
                recovered = recover_stale_jobs(should_stop=should_stop)
                if should_stop():
                    self.stdout.write("收到停止请求，worker 已正常退出")
                    return
                worked = process_once()
                if should_stop():
                    self.stdout.write("当前任务已结束，worker 已正常退出")
                    return
                if options["once"]:
                    self.stdout.write(
                        f"本轮处理队列项：{int(worked)}；恢复成功：{recovered['recovered']}；"
                        f"到期释放：{recovered['expired']}")
                    return
                if not worked:
                    time.sleep(interval)
        except KeyboardInterrupt:
            self.stdout.write("worker 已停止；在途任务将按持久记录恢复")
        finally:
            if handle_sigterm:
                signal.signal(signal.SIGTERM, previous_sigterm)
            close_old_connections()

