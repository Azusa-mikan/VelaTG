from collections import deque
import logging
import threading
from typing import Any

logging.basicConfig(
    level=logging.INFO,
    format='%(asctime)s - %(name)s - %(levelname)s - %(message)s',
    datefmt='%Y-%m-%d %H:%M:%S',
)

_LOG_TIME_FMT = "%Y-%m-%d %H:%M:%S"
_KNOWN_LEVELS = ("DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL")


class MemoryLogHandler(logging.Handler):
    """线程安全的内存环形日志处理器，支持按游标、级别与关键词检索。"""

    def __init__(self, maxlen: int = 1000) -> None:
        super().__init__()
        self._records: deque[dict[str, Any]] = deque(maxlen=maxlen)
        self._lock = threading.Lock()
        self._seq = 0
        self.setFormatter(logging.Formatter(datefmt=_LOG_TIME_FMT))

    def emit(self, record: logging.LogRecord) -> None:
        try:
            formatter = self.formatter or logging.Formatter(datefmt=_LOG_TIME_FMT)
            timestamp = formatter.formatTime(record, _LOG_TIME_FMT)
            message = record.getMessage()
            traceback_text: str | None = None
            if record.exc_info and record.exc_info[0] is not None:
                traceback_text = formatter.formatException(record.exc_info)

            with self._lock:
                self._seq += 1
                self._records.append(
                    {
                        "seq": self._seq,
                        "timestamp": timestamp,
                        "level": record.levelname,
                        "logger": record.name,
                        "message": message,
                        "traceback": traceback_text,
                    }
                )
        except Exception:
            self.handleError(record)

    def query(
        self,
        *,
        level: str | None = None,
        keyword: str | None = None,
        after_seq: int = 0,
        limit: int = 200,
    ) -> dict[str, Any]:
        norm_level = (level or "").strip().upper()
        if norm_level == "ALL":
            norm_level = ""
        norm_kw = (keyword or "").strip().lower()
        clamped_limit = max(1, min(1000, limit))

        with self._lock:
            snapshot = list(self._records)
            latest_seq = self._seq

        counts: dict[str, int] = {lvl: 0 for lvl in _KNOWN_LEVELS}
        matched: list[dict[str, Any]] = []
        for item in snapshot:
            lvl = item["level"]
            counts[lvl] = counts.get(lvl, 0) + 1

            if item["seq"] <= after_seq:
                continue
            if norm_level and lvl != norm_level:
                continue
            if norm_kw:
                haystack = (
                    f"{item['logger']}\n{item['message']}\n{item['traceback'] or ''}"
                ).lower()
                if norm_kw not in haystack:
                    continue
            matched.append(item)

        if len(matched) > clamped_limit:
            matched = matched[-clamped_limit:]

        return {
            "items": matched,
            "latest_seq": latest_seq,
            "total_buffered": len(snapshot),
            "counts": counts,
        }

    def clear(self) -> int:
        with self._lock:
            count = len(self._records)
            self._records.clear()
        return count


memory_log_handler = MemoryLogHandler(maxlen=1000)
_root_logger = logging.getLogger()
if memory_log_handler not in _root_logger.handlers:
    _root_logger.addHandler(memory_log_handler)

logger = logging.getLogger(__name__)
tg_log = logging.getLogger("telegram.ext.Application")

logging.getLogger("httpx").setLevel(logging.ERROR)
logging.getLogger("httpx2").setLevel(logging.ERROR)
logging.getLogger("uvicorn.access").disabled = True
