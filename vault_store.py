"""SQLite (WAL) persistence and silent background refresh worker for Morpho Vault Radar.

Architecture (monolithic single-process):
- `VaultStore`: stores latest gzip-compressed `VaultSnapshot` + APY/TVL metadata
  in `vault_latest`, plus lightweight periodic scalar summaries in `vault_history`.
- `BackgroundVaultRefresher`: spawns one daemon thread per process that silently
  refreshes all preset vaults on a fixed interval with staggered requests so the
  Streamlit UI stays read-only and never lets users spam upstream Morpho APIs.
"""

from __future__ import annotations

import gzip
import logging
import os
import re
import sqlite3
import threading
import time
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from dashboard_scoring import compute_vault_scorecard, fetch_vault_apy_meta
from mvcf import fetch_vault_snapshot, run_all_detectors
from mvcf.state import VaultSnapshot

logger = logging.getLogger(__name__)

DEFAULT_DB_PATH = Path(
    os.environ.get(
        "MVCF_DB_PATH",
        str(Path(__file__).resolve().parent / "data" / "vault_radar.db"),
    )
)

_ETH_ADDRESS_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")
_DEFAULT_HISTORY_INTERVAL_S = 900  # record at most 1 history summary row / 15 min / vault
_DEFAULT_HISTORY_RETENTION_S = 365 * 86400  # keep 1 year of lightweight scalar history


class CustomFetchRateLimitError(RuntimeError):
    """Raised when on-demand custom vault lookups exceed the global rate limit."""


def normalize_vault_address(addr: str) -> str | None:
    """Return lowercase 0x-prefixed 40-hex Ethereum address, or None if invalid."""
    cleaned = addr.strip()
    if not _ETH_ADDRESS_RE.match(cleaned):
        return None
    return cleaned.lower()


@dataclass(frozen=True)
class VaultRecord:
    """Deserialized vault snapshot + metadata read from SQLite."""

    vault_address: str
    snapshot: VaultSnapshot
    apy_meta: dict[str, float | None]
    fetched_at: float
    is_preset: bool
    last_error: str | None = None


@dataclass(frozen=True)
class HistorySummary:
    """Lightweight scalar metrics saved periodically for trend analysis."""

    tvl_usd: float | None
    apy: float | None
    net_apy: float | None
    total_score: float
    grade: str
    t3_ratio: float
    max_utilization: float | None


class VaultStore:
    """Thread-safe SQLite (WAL) store for latest vault snapshots and history summaries."""

    def __init__(
        self,
        db_path: Path | str = DEFAULT_DB_PATH,
        *,
        max_custom_vaults: int = 50,
        history_interval_seconds: int = _DEFAULT_HISTORY_INTERVAL_S,
        history_retention_seconds: int = _DEFAULT_HISTORY_RETENTION_S,
    ) -> None:
        self.db_path = Path(db_path)
        self.max_custom_vaults = max_custom_vaults
        self.history_interval_seconds = history_interval_seconds
        self.history_retention_seconds = history_retention_seconds
        self._write_lock = threading.Lock()
        self._cache_lock = threading.Lock()
        self._mem_cache: dict[str, VaultRecord] = {}
        self._mem_cache_max = 64
        self.init_db()

    def _connect(self) -> sqlite3.Connection:
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(self.db_path), timeout=10.0)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA busy_timeout=5000;")
        return conn

    def init_db(self) -> None:
        with self._write_lock:
            with self._connect() as conn:
                conn.executescript(
                    """
                    CREATE TABLE IF NOT EXISTS vault_latest (
                        vault_address TEXT PRIMARY KEY,
                        is_preset INTEGER NOT NULL DEFAULT 0,
                        snapshot_gzip BLOB NOT NULL,
                        apy REAL,
                        net_apy REAL,
                        tvl_usd REAL,
                        fetched_at REAL NOT NULL,
                        apy_fetched_at REAL,
                        last_error TEXT,
                        last_attempt_at REAL
                    );

                    CREATE INDEX IF NOT EXISTS idx_vault_latest_preset_ts
                        ON vault_latest(is_preset, fetched_at);

                    CREATE TABLE IF NOT EXISTS vault_history (
                        id INTEGER PRIMARY KEY AUTOINCREMENT,
                        vault_address TEXT NOT NULL,
                        recorded_at REAL NOT NULL,
                        tvl_usd REAL,
                        apy REAL,
                        net_apy REAL,
                        total_score REAL,
                        grade TEXT,
                        t3_ratio REAL,
                        max_utilization REAL
                    );

                    CREATE INDEX IF NOT EXISTS idx_vault_history_addr_ts
                        ON vault_history(vault_address, recorded_at DESC);
                    """
                )

    def get_latest(self, vault_address: str) -> VaultRecord | None:
        norm = normalize_vault_address(vault_address)
        if norm is None:
            return None
        with self._connect() as conn:
            meta_row = conn.execute(
                "SELECT fetched_at, last_error FROM vault_latest WHERE vault_address = ?",
                (norm,),
            ).fetchone()
            if meta_row is None:
                with self._cache_lock:
                    self._mem_cache.pop(norm, None)
                return None

            fetched_at = float(meta_row["fetched_at"])
            last_error = meta_row["last_error"]
            with self._cache_lock:
                cached = self._mem_cache.get(norm)
                if (
                    cached is not None
                    and cached.fetched_at == fetched_at
                    and cached.last_error == last_error
                ):
                    return cached

            row = conn.execute(
                """
                SELECT vault_address, is_preset, snapshot_gzip, apy, net_apy,
                       tvl_usd, fetched_at, last_error
                FROM vault_latest
                WHERE vault_address = ?
                """,
                (norm,),
            ).fetchone()
        if row is None:
            return None
        raw_json = gzip.decompress(row["snapshot_gzip"]).decode("utf-8")
        snapshot = VaultSnapshot.model_validate_json(raw_json)
        record = VaultRecord(
            vault_address=row["vault_address"],
            snapshot=snapshot,
            apy_meta={
                "apy": row["apy"],
                "net_apy": row["net_apy"],
                "tvl_usd": row["tvl_usd"],
            },
            fetched_at=float(row["fetched_at"]),
            is_preset=bool(row["is_preset"]),
            last_error=row["last_error"],
        )
        with self._cache_lock:
            if len(self._mem_cache) >= self._mem_cache_max and norm not in self._mem_cache:
                oldest_key = min(self._mem_cache, key=lambda k: self._mem_cache[k].fetched_at)
                self._mem_cache.pop(oldest_key, None)
            self._mem_cache[norm] = record
        return record

    def get_fetched_at(self, vault_address: str) -> float | None:
        norm = normalize_vault_address(vault_address)
        if norm is None:
            return None
        with self._connect() as conn:
            row = conn.execute(
                "SELECT fetched_at FROM vault_latest WHERE vault_address = ?",
                (norm,),
            ).fetchone()
        return float(row["fetched_at"]) if row is not None else None

    def upsert_vault(
        self,
        vault_address: str,
        snapshot: VaultSnapshot,
        apy_meta: dict[str, float | None],
        *,
        is_preset: bool,
        fetched_at: float | None = None,
        history_summary: HistorySummary | None = None,
    ) -> VaultRecord:
        norm = normalize_vault_address(vault_address)
        if norm is None:
            raise ValueError(f"Invalid Ethereum address: {vault_address}")
        now = time.time() if fetched_at is None else float(fetched_at)
        compressed = gzip.compress(snapshot.model_dump_json().encode("utf-8"), compresslevel=6)
        has_valid_apy = any(v is not None for v in apy_meta.values())

        with self._write_lock:
            with self._connect() as conn:
                existing = conn.execute(
                    "SELECT is_preset, apy, net_apy, tvl_usd, apy_fetched_at "
                    "FROM vault_latest WHERE vault_address = ?",
                    (norm,),
                ).fetchone()

                effective_is_preset = 1 if (is_preset or (existing and existing["is_preset"])) else 0
                if has_valid_apy:
                    eff_apy = apy_meta.get("apy")
                    eff_net_apy = apy_meta.get("net_apy")
                    eff_tvl_usd = apy_meta.get("tvl_usd")
                    eff_apy_ts: float | None = now
                elif existing is not None:
                    # Preserve previous valid APY/TVL when transient APY fetch fails
                    eff_apy = existing["apy"]
                    eff_net_apy = existing["net_apy"]
                    eff_tvl_usd = existing["tvl_usd"]
                    eff_apy_ts = existing["apy_fetched_at"]
                else:
                    eff_apy = None
                    eff_net_apy = None
                    eff_tvl_usd = None
                    eff_apy_ts = None

                conn.execute(
                    """
                    INSERT INTO vault_latest (
                        vault_address, is_preset, snapshot_gzip,
                        apy, net_apy, tvl_usd,
                        fetched_at, apy_fetched_at, last_error, last_attempt_at
                    )
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
                    ON CONFLICT(vault_address) DO UPDATE SET
                        is_preset = excluded.is_preset,
                        snapshot_gzip = excluded.snapshot_gzip,
                        apy = excluded.apy,
                        net_apy = excluded.net_apy,
                        tvl_usd = excluded.tvl_usd,
                        fetched_at = excluded.fetched_at,
                        apy_fetched_at = excluded.apy_fetched_at,
                        last_error = NULL,
                        last_attempt_at = excluded.last_attempt_at
                    """,
                    (
                        norm,
                        effective_is_preset,
                        compressed,
                        eff_apy,
                        eff_net_apy,
                        eff_tvl_usd,
                        now,
                        eff_apy_ts,
                        now,
                    ),
                )

                # Optionally append throttled scalar history for preset vaults
                if history_summary is not None and effective_is_preset:
                    last_hist = conn.execute(
                        """
                        SELECT recorded_at FROM vault_history
                        WHERE vault_address = ?
                        ORDER BY recorded_at DESC
                        LIMIT 1
                        """,
                        (norm,),
                    ).fetchone()
                    if (
                        last_hist is None
                        or (now - float(last_hist["recorded_at"])) >= self.history_interval_seconds
                    ):
                        conn.execute(
                            """
                            INSERT INTO vault_history (
                                vault_address, recorded_at, tvl_usd, apy, net_apy,
                                total_score, grade, t3_ratio, max_utilization
                            )
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                            """,
                            (
                                norm,
                                now,
                                eff_tvl_usd,
                                eff_apy,
                                eff_net_apy,
                                history_summary.total_score,
                                history_summary.grade,
                                history_summary.t3_ratio,
                                history_summary.max_utilization,
                            ),
                        )
                        cutoff = now - self.history_retention_seconds
                        conn.execute(
                            "DELETE FROM vault_history WHERE recorded_at < ?",
                            (cutoff,),
                        )

                # Bound custom (non-preset) vault rows so disk cannot grow unbounded
                if not effective_is_preset and self.max_custom_vaults > 0:
                    conn.execute(
                        """
                        DELETE FROM vault_latest
                        WHERE is_preset = 0
                          AND vault_address NOT IN (
                              SELECT vault_address FROM vault_latest
                              WHERE is_preset = 0
                              ORDER BY fetched_at DESC
                              LIMIT ?
                          )
                        """,
                        (self.max_custom_vaults,),
                    )

        record = VaultRecord(
            vault_address=norm,
            snapshot=snapshot,
            apy_meta={
                "apy": eff_apy,
                "net_apy": eff_net_apy,
                "tvl_usd": eff_tvl_usd,
            },
            fetched_at=now,
            is_preset=bool(effective_is_preset),
            last_error=None,
        )
        with self._cache_lock:
            if len(self._mem_cache) >= self._mem_cache_max and norm not in self._mem_cache:
                oldest_key = min(self._mem_cache, key=lambda k: self._mem_cache[k].fetched_at)
                self._mem_cache.pop(oldest_key, None)
            self._mem_cache[norm] = record
        return record

    def record_attempt_error(self, vault_address: str, error_msg: str) -> None:
        """Record a failed background attempt without overwriting existing snapshot data."""
        norm = normalize_vault_address(vault_address)
        if norm is None:
            return
        now = time.time()
        with self._write_lock:
            with self._connect() as conn:
                conn.execute(
                    """
                    UPDATE vault_latest
                    SET last_error = ?, last_attempt_at = ?
                    WHERE vault_address = ?
                    """,
                    (error_msg[:500], now, norm),
                )

    def get_preset_sync_stats(self, preset_addresses: list[str]) -> dict[str, Any]:
        norms = [n for a in preset_addresses if (n := normalize_vault_address(a)) is not None]
        if not norms:
            return {"synced_count": 0, "total_count": 0, "latest_fetched_at": None}
        placeholders = ",".join("?" for _ in norms)
        with self._connect() as conn:
            row = conn.execute(
                f"""
                SELECT COUNT(*) AS cnt, MAX(fetched_at) AS max_ts, MIN(fetched_at) AS min_ts
                FROM vault_latest
                WHERE vault_address IN ({placeholders})
                """,
                norms,
            ).fetchone()
        return {
            "synced_count": int(row["cnt"]) if row else 0,
            "total_count": len(norms),
            "latest_fetched_at": float(row["max_ts"]) if row and row["max_ts"] is not None else None,
            "oldest_fetched_at": float(row["min_ts"]) if row and row["min_ts"] is not None else None,
        }

    def list_history(self, vault_address: str, limit: int = 200) -> list[dict[str, Any]]:
        norm = normalize_vault_address(vault_address)
        if norm is None:
            return []
        with self._connect() as conn:
            rows = conn.execute(
                """
                SELECT recorded_at, tvl_usd, apy, net_apy,
                       total_score, grade, t3_ratio, max_utilization
                FROM vault_history
                WHERE vault_address = ?
                ORDER BY recorded_at DESC
                LIMIT ?
                """,
                (norm, limit),
            ).fetchall()
        return [dict(r) for r in rows]


class BackgroundVaultRefresher:
    """Single-process silent background refresher backed by `VaultStore`."""

    def __init__(
        self,
        store: VaultStore,
        preset_addresses: list[str],
        symbol_map: dict[str, str],
        *,
        interval_seconds: int = 300,
        stagger_seconds: float = 1.5,
        custom_rate_limit_per_min: int = 3,
        snapshot_fetcher: Callable[[str], VaultSnapshot] = fetch_vault_snapshot,
        apy_fetcher: Callable[[str], dict[str, float | None]] | None = None,
    ) -> None:
        self.store = store
        self.preset_addresses = [
            n for a in preset_addresses if (n := normalize_vault_address(a)) is not None
        ]
        self._preset_set = set(self.preset_addresses)
        self.symbol_map = symbol_map
        self.interval_seconds = interval_seconds
        self.stagger_seconds = stagger_seconds
        self.custom_rate_limit_per_min = custom_rate_limit_per_min
        self._snapshot_fetcher = snapshot_fetcher
        self._apy_fetcher = apy_fetcher or (lambda addr: fetch_vault_apy_meta(addr, chain_id=1))

        self._stop_event = threading.Event()
        self._thread_lock = threading.Lock()
        self._thread: threading.Thread | None = None
        self._vault_locks_guard = threading.Lock()
        self._vault_locks: dict[str, threading.Lock] = {}
        self._custom_rate_lock = threading.Lock()
        self._custom_fetch_times: deque[float] = deque()

    def _get_vault_lock(self, norm_address: str) -> threading.Lock:
        with self._vault_locks_guard:
            lock = self._vault_locks.get(norm_address)
            if lock is None:
                lock = threading.Lock()
                self._vault_locks[norm_address] = lock
            return lock

    def start(self) -> None:
        """Idempotently start the silent background daemon thread."""
        with self._thread_lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stop_event.clear()
            self._thread = threading.Thread(
                target=self._run_loop,
                name="mvcf-background-refresher",
                daemon=True,
            )
            self._thread.start()

    def stop(self, timeout: float = 5.0) -> None:
        self._stop_event.set()
        with self._thread_lock:
            thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=timeout)

    def _build_history_summary(
        self,
        snapshot: VaultSnapshot,
        apy_meta: dict[str, float | None],
    ) -> HistorySummary:
        results = run_all_detectors(snapshot)
        scorecard = compute_vault_scorecard(snapshot, results, self.symbol_map)
        finite_utils = [
            m.utilization
            for m in snapshot.markets
            if m.utilization != float("inf")
        ]
        max_util = max(finite_utils) if finite_utils else None
        return HistorySummary(
            tvl_usd=apy_meta.get("tvl_usd"),
            apy=apy_meta.get("apy"),
            net_apy=apy_meta.get("net_apy"),
            total_score=scorecard.total_score,
            grade=scorecard.grade,
            t3_ratio=scorecard.tier_mix[3],
            max_utilization=max_util,
        )

    def sync_one(self, vault_address: str, *, is_preset: bool | None = None) -> VaultRecord:
        """Fetch one vault from Morpho API and atomically persist into SQLite."""
        norm = normalize_vault_address(vault_address)
        if norm is None:
            raise ValueError(f"Invalid Ethereum address: {vault_address}")
        effective_preset = (norm in self._preset_set) if is_preset is None else is_preset
        vlock = self._get_vault_lock(norm)
        with vlock:
            try:
                snapshot = self._snapshot_fetcher(norm)
                apy_meta = self._apy_fetcher(norm)
                summary = (
                    self._build_history_summary(snapshot, apy_meta)
                    if effective_preset
                    else None
                )
                return self.store.upsert_vault(
                    norm,
                    snapshot,
                    apy_meta,
                    is_preset=effective_preset,
                    history_summary=summary,
                )
            except Exception as exc:
                self.store.record_attempt_error(norm, str(exc))
                raise

    def _consume_custom_quota(self) -> bool:
        now = time.monotonic()
        with self._custom_rate_lock:
            while self._custom_fetch_times and (now - self._custom_fetch_times[0]) >= 60.0:
                self._custom_fetch_times.popleft()
            if len(self._custom_fetch_times) >= self.custom_rate_limit_per_min:
                return False
            self._custom_fetch_times.append(now)
            return True

    def get_or_fetch(self, vault_address: str) -> VaultRecord:
        """Read vault data from SQLite; only fetch on-demand when missing (or stale custom)."""
        norm = normalize_vault_address(vault_address)
        if norm is None:
            raise ValueError(f"Invalid Ethereum address: {vault_address}")
        is_preset = norm in self._preset_set
        existing = self.store.get_latest(norm)

        if is_preset:
            # Preset vaults are kept fresh silently by the background worker.
            # Return stored record immediately if present; only fetch synchronously on
            # cold-boot before the worker has populated this vault once.
            if existing is not None:
                return existing
            return self.sync_one(norm, is_preset=True)

        # Custom (non-preset) vault: return if still within TTL
        now = time.time()
        if existing is not None and (now - existing.fetched_at) < self.interval_seconds:
            return existing

        if not self._consume_custom_quota():
            if existing is not None:
                return existing
            raise CustomFetchRateLimitError(
                "Custom vault lookup rate limit reached; please retry in a minute."
            )

        try:
            return self.sync_one(norm, is_preset=False)
        except Exception:
            if existing is not None:
                return existing
            raise

    def refresh_stale_presets_once(self) -> int:
        """Refresh all preset vaults whose stored snapshot is missing or older than interval."""
        updated = 0
        for idx, addr in enumerate(self.preset_addresses):
            if self._stop_event.is_set():
                break
            fetched_at = self.store.get_fetched_at(addr)
            if fetched_at is not None and (time.time() - fetched_at) < self.interval_seconds:
                continue
            try:
                self.sync_one(addr, is_preset=True)
                updated += 1
            except Exception as exc:  # noqa: BLE001
                logger.warning("Background sync failed for %s: %s", addr, exc)
            if idx + 1 < len(self.preset_addresses) and self.stagger_seconds > 0:
                if self._stop_event.wait(self.stagger_seconds):
                    break
        return updated

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            try:
                self.refresh_stale_presets_once()
            except Exception as exc:  # noqa: BLE001
                logger.warning("Background refresher cycle error: %s", exc)
            # Poll every 10 seconds to pick up any vault crossing the TTL boundary
            self._stop_event.wait(10.0)
