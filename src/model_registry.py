import asyncio
import json
from pathlib import Path
import re
import time
from typing import Any, Literal, NamedTuple

from src.config import config
from src.constants import DATA_DIR
from src.interface import http_client
from src.log import logger

MODELS_DEV_API_URL = "https://models.dev/api.json"
MODELS_DEV_CACHE_FILE = DATA_DIR / "models_dev_cache.json"
MODELS_DEV_CACHE_TTL_SECONDS = 86400.0

_PREFERRED_PROVIDER_ORDER = (
    "openai",
    "anthropic",
    "google",
    "deepseek",
    "xai",
    "mistral",
    "qwen",
    "zhipu",
    "moonshotai",
    "meta",
)
_PREFERRED_PROVIDER_RANK = {
    name: idx for idx, name in enumerate(_PREFERRED_PROVIDER_ORDER)
}
_DATE_SUFFIX_RE = re.compile(r"-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest)$")


class ResolvedModelLimits(NamedTuple):
    max_context: int | None
    max_output: int | None
    auto_max_context: int | None
    auto_max_output: int | None
    manual_max_context: int | None
    manual_max_output: int | None
    source: Literal["manual", "models.dev", "none"]


def _parse_positive_int(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    return None


class ModelRegistry:
    """管理 models.dev 元数据缓存与手动配置限额合并。"""

    def __init__(self, cache_file: Path = MODELS_DEV_CACHE_FILE) -> None:
        self.cache_file = cache_file
        self._models: dict[str, tuple[int | None, int | None]] = {}
        self._fetched_at: float | None = None
        self._refresh_lock = asyncio.Lock()

    @property
    def fetched_at(self) -> float | None:
        return self._fetched_at

    @property
    def model_count(self) -> int:
        return len(self._models)

    def _is_fresh(self) -> bool:
        if self._fetched_at is None or not self._models:
            return False
        return (time.time() - self._fetched_at) < MODELS_DEV_CACHE_TTL_SECONDS

    def load_from_disk(self) -> bool:
        if not self.cache_file.exists():
            return False
        try:
            payload = json.loads(self.cache_file.read_bytes())
        except Exception as exc:
            logger.warning("读取 models.dev 本地缓存失败: %s", exc)
            return False

        if not isinstance(payload, dict):
            return False

        raw_models = payload.get("models")
        if not isinstance(raw_models, dict):
            return False

        parsed: dict[str, tuple[int | None, int | None]] = {}
        for key, entry in raw_models.items():
            if not isinstance(key, str) or not isinstance(entry, dict):
                continue
            ctx = _parse_positive_int(entry.get("context"))
            out = _parse_positive_int(entry.get("output"))
            if ctx is not None or out is not None:
                parsed[key.lower()] = (ctx, out)

        fetched_at_raw = payload.get("fetched_at")
        self._models = parsed
        self._fetched_at = (
            float(fetched_at_raw)
            if isinstance(fetched_at_raw, (int, float))
            else None
        )
        return bool(parsed)

    @staticmethod
    def _build_compact_index(
        catalog: dict[str, Any],
    ) -> dict[str, tuple[int | None, int | None]]:
        index: dict[str, tuple[int | None, int | None]] = {}
        short_ranks: dict[str, int] = {}

        sorted_providers = sorted(
            catalog.items(),
            key=lambda kv: (
                _PREFERRED_PROVIDER_RANK.get(str(kv[0]).lower(), 999),
                str(kv[0]).lower(),
            ),
        )

        for provider_id, provider_data in sorted_providers:
            if not isinstance(provider_data, dict):
                continue
            p_key = str(provider_id).strip().lower()
            p_rank = _PREFERRED_PROVIDER_RANK.get(p_key, 999)
            raw_models = provider_data.get("models")
            if not isinstance(raw_models, dict):
                continue

            for model_id, model_data in raw_models.items():
                if not isinstance(model_data, dict):
                    continue
                limit = model_data.get("limit")
                if not isinstance(limit, dict):
                    continue
                ctx = _parse_positive_int(limit.get("context"))
                out = _parse_positive_int(limit.get("output"))
                if ctx is None and out is None:
                    continue

                m_key = str(model_id).strip().lower()
                if not m_key:
                    continue

                scoped_key = f"{p_key}/{m_key}" if "/" not in m_key else m_key
                index[scoped_key] = (ctx, out)

                short_key = m_key.split("/", 1)[-1]
                for alias in (m_key, short_key):
                    prev_rank = short_ranks.get(alias)
                    if prev_rank is None or p_rank < prev_rank:
                        index[alias] = (ctx, out)
                        short_ranks[alias] = p_rank

        return index

    def _save_to_disk(self, fetched_at: float) -> None:
        self.cache_file.parent.mkdir(parents=True, exist_ok=True)
        payload = {
            "fetched_at": fetched_at,
            "models": {
                key: {"context": ctx, "output": out}
                for key, (ctx, out) in self._models.items()
            },
        }
        tmp_file = self.cache_file.with_suffix(".json.tmp")
        tmp_file.write_text(
            json.dumps(payload, ensure_ascii=True, separators=(",", ":")),
            encoding="utf-8",
        )
        tmp_file.replace(self.cache_file)

    async def refresh(self, *, force: bool = False) -> bool:
        async with self._refresh_lock:
            if not force and self._is_fresh():
                return False

            response = await http_client.get(MODELS_DEV_API_URL, timeout=20.0)
            response.raise_for_status()
            raw_catalog = response.json()
            if not isinstance(raw_catalog, dict):
                raise ValueError("models.dev 返回格式异常")

            index = self._build_compact_index(raw_catalog)
            if not index:
                raise ValueError("models.dev 返回的模型目录为空")

            now = time.time()
            self._models = index
            self._fetched_at = now
            self._save_to_disk(now)
            logger.info("已更新 models.dev 元数据缓存（索引条目 %d 个）", len(index))
            return True

    def lookup_auto_limits(
        self,
        provider_name: str,
        model_name: str,
    ) -> tuple[int | None, int | None]:
        if not self._models:
            return None, None

        p_norm = provider_name.strip().lower()
        m_norm = model_name.strip().lower()
        if not m_norm:
            return None, None

        candidates: list[str] = []
        if p_norm:
            candidates.append(f"{p_norm}/{m_norm}")
        candidates.append(m_norm)

        if "/" in m_norm:
            tail = m_norm.split("/", 1)[-1]
            candidates.append(tail)
            stripped_tail = _DATE_SUFFIX_RE.sub("", tail)
            if stripped_tail != tail:
                candidates.append(stripped_tail)

        stripped_full = _DATE_SUFFIX_RE.sub("", m_norm)
        if stripped_full != m_norm:
            if p_norm:
                candidates.append(f"{p_norm}/{stripped_full}")
            candidates.append(stripped_full)

        for key in candidates:
            hit = self._models.get(key)
            if hit is not None:
                return hit

        return None, None

    @staticmethod
    def get_manual_limits(
        provider_name: str,
        model_name: str,
    ) -> tuple[int | None, int | None]:
        for provider in config.providers:
            if provider.name != provider_name:
                continue
            limit_cfg = provider.model_limits.get(model_name)
            if limit_cfg is None:
                return None, None
            return limit_cfg.max_context, limit_cfg.max_output
        return None, None

    def get_manual_max_output(
        self,
        provider_name: str,
        model_name: str,
    ) -> int | None:
        _, manual_output = self.get_manual_limits(provider_name, model_name)
        return manual_output

    def resolve_limits(
        self,
        provider_name: str,
        model_name: str,
    ) -> ResolvedModelLimits:
        manual_ctx, manual_out = self.get_manual_limits(provider_name, model_name)
        auto_ctx, auto_out = self.lookup_auto_limits(provider_name, model_name)

        eff_ctx = manual_ctx if manual_ctx is not None else auto_ctx
        eff_out = manual_out if manual_out is not None else auto_out

        if manual_ctx is not None or manual_out is not None:
            source: Literal["manual", "models.dev", "none"] = "manual"
        elif auto_ctx is not None or auto_out is not None:
            source = "models.dev"
        else:
            source = "none"

        return ResolvedModelLimits(
            max_context=eff_ctx,
            max_output=eff_out,
            auto_max_context=auto_ctx,
            auto_max_output=auto_out,
            manual_max_context=manual_ctx,
            manual_max_output=manual_out,
            source=source,
        )


model_registry = ModelRegistry()
