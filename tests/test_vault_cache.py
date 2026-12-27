"""Unit tests for pure in-memory TTL + LRU + singleflight VaultLRUCache."""

from __future__ import annotations

import sys
import threading
import time
from pathlib import Path

import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from mvcf import load_fixture  # noqa: E402
from vault_cache import VaultLRUCache, normalize_vault_address  # noqa: E402


def _snap(addr: str, *, block: int = 100):
    base = load_fixture("steakhouse_usdc_snapshot_demo")
    return base.model_copy(update={"vault_address": addr, "block": block})


def test_normalize_vault_address() -> None:
    assert (
        normalize_vault_address("  0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB ")
        == "0xbeef01735c132ada46aa9aa4c54623caa92a64cb"
    )
    assert normalize_vault_address("0x1234") is None
    assert normalize_vault_address("") is None
    assert normalize_vault_address("0x" + "g" * 40) is None


def test_ttl_hit_and_expiration_refresh() -> None:
    now = {"t": 1000.0}
    calls: list[tuple[int, str]] = []

    def fetch_snap(addr: str, chain_id: int = 1):
        calls.append((chain_id, addr))
        return _snap(addr, block=len(calls))

    cache = VaultLRUCache(
        ttl_seconds=900.0,
        max_entries=16,
        snapshot_fetcher=fetch_snap,
        apy_fetcher=lambda addr, chain_id=1: {"apy": 0.05, "net_apy": 0.048, "tvl_usd": 1e6},
        clock=lambda: now["t"],
    )

    a = "0x1111111111111111111111111111111111111111"
    r1 = cache.get_or_fetch(a, chain_id=1)
    assert r1.snapshot.block == 1
    assert len(calls) == 1

    # Within 15 minutes (899s later) -> served from cache without refetching
    now["t"] += 899.0
    r2 = cache.get_or_fetch(a.upper().replace("0X", "0x"), chain_id=1)
    assert r2.snapshot.block == 1
    assert len(calls) == 1

    # Same address on Base (chain_id=8453) is isolated and fetches separately
    r_base = cache.get_or_fetch(a, chain_id=8453)
    assert r_base.chain_id == 8453
    assert r_base.snapshot.block == 2
    assert len(calls) == 2

    # Past 15 minutes (900s) -> refetches Ethereum entry
    now["t"] += 2.0
    r3 = cache.get_or_fetch(a, chain_id=1)
    assert r3.snapshot.block == 3
    assert len(calls) == 3


def test_strict_lru_eviction_order() -> None:
    now = {"t": 1000.0}
    calls: list[str] = []

    def fetch_snap(addr: str, chain_id: int = 1):
        calls.append(addr)
        return _snap(addr)

    cache = VaultLRUCache(
        ttl_seconds=900.0,
        max_entries=2,
        snapshot_fetcher=fetch_snap,
        apy_fetcher=lambda addr, chain_id=1: {"apy": 0.04, "net_apy": 0.04, "tvl_usd": 1e5},
        clock=lambda: now["t"],
    )

    a = "0x0000000000000000000000000000000000000001"
    b = "0x0000000000000000000000000000000000000002"
    c = "0x0000000000000000000000000000000000000003"

    cache.get_or_fetch(a)
    cache.get_or_fetch(b)
    assert cache.size() == 2

    # Touch `a` so `b` becomes the least recently used entry
    cache.get_or_fetch(a)
    assert calls == [a, b]

    # Insert `c` -> `b` must be evicted, while `a` and `c` remain cached
    cache.get_or_fetch(c)
    assert cache.size() == 2
    assert cache.get_cached(a) is not None
    assert cache.get_cached(c) is not None
    assert cache.get_cached(b) is None


def test_singleflight_deduplicates_concurrent_fetches() -> None:
    calls = {"n": 0}
    lock = threading.Lock()

    def slow_snap(addr: str, chain_id: int = 1):
        time.sleep(0.08)
        with lock:
            calls["n"] += 1
        return _snap(addr)

    cache = VaultLRUCache(
        ttl_seconds=900.0,
        max_entries=16,
        snapshot_fetcher=slow_snap,
        apy_fetcher=lambda addr, chain_id=1: {"apy": 0.06, "net_apy": 0.06, "tvl_usd": 2e6},
    )

    addr = "0x2222222222222222222222222222222222222222"
    results = []
    threads = [
        threading.Thread(target=lambda: results.append(cache.get_or_fetch(addr, chain_id=8453)))
        for _ in range(8)
    ]
    for th in threads:
        th.start()
    for th in threads:
        th.join()

    assert len(results) == 8
    assert calls["n"] == 1


def test_stale_fallback_apy_preservation_and_negative_cache() -> None:
    now = {"t": 1000.0}
    state = {"fail": False, "none_apy": False}

    def fetch_snap(addr: str, chain_id: int = 1):
        if state["fail"]:
            raise RuntimeError("upstream timeout")
        return _snap(addr, block=int(now["t"]))

    def fetch_apy(addr: str, chain_id: int = 1):
        if state["none_apy"]:
            return {"apy": None, "net_apy": None, "tvl_usd": None}
        return {"apy": 0.055, "net_apy": 0.05, "tvl_usd": 3e6}

    cache = VaultLRUCache(
        ttl_seconds=900.0,
        max_entries=8,
        negative_ttl_seconds=60.0,
        snapshot_fetcher=fetch_snap,
        apy_fetcher=fetch_apy,
        clock=lambda: now["t"],
    )

    addr = "0x3333333333333333333333333333333333333333"
    r1 = cache.get_or_fetch(addr)
    assert r1.apy_meta["apy"] == pytest.approx(0.055)

    # Expire TTL and fail upstream -> gracefully falls back to stale record
    now["t"] += 1000.0
    state["fail"] = True
    r_stale = cache.get_or_fetch(addr)
    assert r_stale.snapshot.block == 1000

    # Succeed snapshot but fail APY -> preserves previous valid APY metadata
    state["fail"] = False
    state["none_apy"] = True
    r2 = cache.get_or_fetch(addr)
    assert r2.snapshot.block == 2000
    assert r2.apy_meta["apy"] == pytest.approx(0.055)

    # Not-found error is negatively cached for 60s
    nf_calls = {"n": 0}

    def not_found(addr: str, chain_id: int = 1):
        nf_calls["n"] += 1
        raise ValueError(f"Vault {addr} not found on chain {chain_id}")

    nf_cache = VaultLRUCache(
        snapshot_fetcher=not_found,
        apy_fetcher=fetch_apy,
        clock=lambda: now["t"],
    )
    missing = "0x4444444444444444444444444444444444444444"
    with pytest.raises(ValueError, match="not found"):
        nf_cache.get_or_fetch(missing)
    with pytest.raises(ValueError, match="not found"):
        nf_cache.get_or_fetch(missing)
    assert nf_calls["n"] == 1
