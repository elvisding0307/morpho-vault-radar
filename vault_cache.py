"""Pure in-memory TTL + LRU + singleflight cache for multi-chain Morpho vaults.

Design:
- Zero database, zero disk I/O, zero background polling threads.
- Entries are keyed by `(chain_id, normalized_vault_address)` and shared across
  all requests in the process.
- Entries remain fresh for `ttl_seconds` (default 15 minutes = 900s).
- Capacity is strictly capped at `max_entries` (default 64) using O(1) true LRU
  eviction (`collections.OrderedDict`).
- Per-key singleflight locking ensures concurrent requests for the same cold
  vault trigger only one upstream Morpho REST API call.
"""

from __future__ import annotations

import re
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass

from dashboard_scoring import fetch_vault_apy_meta
from mvcf import fetch_vault_snapshot
from mvcf.state import VaultSnapshot

_ETH_ADDRESS_RE = re.compile(r"^0x[0-9a-fA-F]{40}$")


def normalize_vault_address(addr: str) -> str | None:
    """Return lowercase 0x-prefixed 40-hex EVM address, or None if invalid."""
    cleaned = addr.strip()
    if not _ETH_ADDRESS_RE.match(cleaned):
        return None
    return cleaned.lower()


@dataclass(frozen=True)
class VaultRecord:
    """Immutable cached vault snapshot + APY/TVL metadata."""

    chain_id: int
    vault_address: str
    snapshot: VaultSnapshot
    apy_meta: dict[str, float | None]
    fetched_at: float


class VaultLRUCache:
    """Thread-safe in-memory TTL + LRU cache with per-vault singleflight locking."""

    def __init__(
        self,
        *,
        ttl_seconds: float = 900.0,
        max_entries: int = 64,
        negative_ttl_seconds: float = 60.0,
        max_negative_entries: int = 128,
        snapshot_fetcher: Callable[..., VaultSnapshot] | None = None,
        apy_fetcher: Callable[..., dict[str, float | None]] | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        if max_entries < 1:
            raise ValueError("max_entries must be >= 1")
        self.ttl_seconds = float(ttl_seconds)
        self.max_entries = int(max_entries)
        self.negative_ttl_seconds = float(negative_ttl_seconds)
        self.max_negative_entries = int(max_negative_entries)
        self._snapshot_fetcher = snapshot_fetcher or (
            lambda addr, chain_id=1: fetch_vault_snapshot(addr, chain_id=chain_id)
        )
        self._apy_fetcher = apy_fetcher or (
            lambda addr, chain_id=1: fetch_vault_apy_meta(addr, chain_id=chain_id)
        )
        self._clock = clock

        self._lock = threading.Lock()
        self._entries: OrderedDict[tuple[int, str], VaultRecord] = OrderedDict()
        self._negative: OrderedDict[tuple[int, str], tuple[float, str]] = OrderedDict()
        self._key_locks: OrderedDict[tuple[int, str], threading.Lock] = OrderedDict()

    def _get_key_lock(self, key: tuple[int, str]) -> threading.Lock:
        with self._lock:
            lock = self._key_locks.get(key)
            if lock is not None:
                self._key_locks.move_to_end(key)
                return lock
            lock = threading.Lock()
            self._key_locks[key] = lock
            # Keep the lock table bounded by pruning oldest idle locks.
            max_locks = max(self.max_entries * 4, 64)
            if len(self._key_locks) > max_locks:
                for old_key in list(self._key_locks.keys()):
                    if len(self._key_locks) <= max_locks:
                        break
                    if old_key == key:
                        continue
                    candidate = self._key_locks[old_key]
                    if not candidate.locked():
                        self._key_locks.pop(old_key, None)
            return lock

    def _call_snapshot_fetcher(self, norm: str, chain_id: int) -> VaultSnapshot:
        try:
            return self._snapshot_fetcher(norm, chain_id=chain_id)
        except TypeError:
            return self._snapshot_fetcher(norm)

    def _call_apy_fetcher(self, norm: str, chain_id: int) -> dict[str, float | None]:
        try:
            return self._apy_fetcher(norm, chain_id=chain_id)
        except TypeError:
            return self._apy_fetcher(norm)

    def _get_fresh_unlocked(
        self,
        key: tuple[int, str],
        now: float,
    ) -> tuple[VaultRecord | None, VaultRecord | None]:
        """Return `(fresh_record, stale_record)` while holding `self._lock`."""
        rec = self._entries.get(key)
        if rec is None:
            return None, None
        if (now - rec.fetched_at) < self.ttl_seconds:
            self._entries.move_to_end(key)
            return rec, None
        return None, rec

    def _put_unlocked(self, key: tuple[int, str], record: VaultRecord) -> None:
        """Insert/update entry and evict least-recently-used entries beyond `max_entries`."""
        self._entries[key] = record
        self._entries.move_to_end(key)
        self._negative.pop(key, None)
        while len(self._entries) > self.max_entries:
            self._entries.popitem(last=False)

    def _record_negative_unlocked(self, key: tuple[int, str], now: float, msg: str) -> None:
        self._negative[key] = (now, msg)
        self._negative.move_to_end(key)
        while len(self._negative) > self.max_negative_entries:
            self._negative.popitem(last=False)

    def _check_negative_unlocked(self, key: tuple[int, str], now: float) -> str | None:
        neg = self._negative.get(key)
        if neg is None:
            return None
        ts, msg = neg
        if (now - ts) < self.negative_ttl_seconds:
            self._negative.move_to_end(key)
            return msg
        self._negative.pop(key, None)
        return None

    def get_cached(self, vault_address: str, *, chain_id: int = 1) -> VaultRecord | None:
        """Return a fresh cached record if present (updating LRU order), else None."""
        norm = normalize_vault_address(vault_address)
        if norm is None:
            return None
        key = (int(chain_id), norm)
        now = self._clock()
        with self._lock:
            fresh, _ = self._get_fresh_unlocked(key, now)
            return fresh

    def get_or_fetch(self, vault_address: str, *, chain_id: int = 1) -> VaultRecord:
        """Return cached record if within TTL, else fetch on-demand via singleflight."""
        norm = normalize_vault_address(vault_address)
        if norm is None:
            raise ValueError(f"Invalid EVM address: {vault_address}")
        cid = int(chain_id)
        key = (cid, norm)

        now = self._clock()
        with self._lock:
            fresh, _ = self._get_fresh_unlocked(key, now)
            if fresh is not None:
                return fresh
            neg_msg = self._check_negative_unlocked(key, now)
            if neg_msg is not None:
                raise ValueError(neg_msg)

        key_lock = self._get_key_lock(key)
        with key_lock:
            # Double-check after acquiring per-vault lock (singleflight).
            now = self._clock()
            with self._lock:
                fresh, stale = self._get_fresh_unlocked(key, now)
                if fresh is not None:
                    return fresh
                neg_msg = self._check_negative_unlocked(key, now)
                if neg_msg is not None:
                    raise ValueError(neg_msg)

            try:
                snapshot = self._call_snapshot_fetcher(norm, cid)
                apy_meta = self._call_apy_fetcher(norm, cid)
            except ValueError as exc:
                # Cache "not found" errors briefly so bad addresses do not hammer upstream.
                with self._lock:
                    if stale is not None:
                        return stale
                    if "not found" in str(exc).lower():
                        self._record_negative_unlocked(key, self._clock(), str(exc))
                raise
            except Exception:
                if stale is not None:
                    return stale
                raise

            # Preserve previous valid APY metadata if transient APY lookup returned all-None.
            has_valid_apy = any(v is not None for v in apy_meta.values())
            effective_apy = (
                apy_meta
                if has_valid_apy
                else (dict(stale.apy_meta) if stale is not None else apy_meta)
            )
            record = VaultRecord(
                chain_id=cid,
                vault_address=norm,
                snapshot=snapshot,
                apy_meta=effective_apy,
                fetched_at=self._clock(),
            )
            with self._lock:
                self._put_unlocked(key, record)
            return record

    def size(self) -> int:
        with self._lock:
            return len(self._entries)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
            self._negative.clear()
