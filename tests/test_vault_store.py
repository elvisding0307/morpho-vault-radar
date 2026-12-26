"""Unit tests for SQLite VaultStore and BackgroundVaultRefresher."""

from __future__ import annotations

import sys
import time
from pathlib import Path

import pytest

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from mvcf import load_fixture  # noqa: E402
from vault_store import (  # noqa: E402
    BackgroundVaultRefresher,
    CustomFetchRateLimitError,
    HistorySummary,
    VaultStore,
    normalize_vault_address,
)


def _sample_snapshot(addr: str):
    base = load_fixture("steakhouse_usdc_snapshot_demo")
    return base.model_copy(update={"vault_address": addr})


def test_normalize_vault_address() -> None:
    assert (
        normalize_vault_address("  0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB ")
        == "0xbeef01735c132ada46aa9aa4c54623caa92a64cb"
    )
    assert normalize_vault_address("0x1234") is None
    assert normalize_vault_address("") is None
    assert normalize_vault_address("0x" + "g" * 40) is None


def test_store_upsert_roundtrip_and_preserve_apy_on_failure(tmp_path: Path) -> None:
    store = VaultStore(tmp_path / "radar.db")
    addr = "0x1111111111111111111111111111111111111111"
    snap = _sample_snapshot(addr)

    rec1 = store.upsert_vault(
        addr.upper().replace("0X", "0x"),
        snap,
        {"apy": 0.062, "net_apy": 0.058, "tvl_usd": 12_345_678.0},
        is_preset=True,
        fetched_at=1000.0,
    )
    assert rec1.vault_address == addr
    assert rec1.apy_meta["apy"] == pytest.approx(0.062)

    loaded = store.get_latest(addr)
    assert loaded is not None
    assert loaded.snapshot == snap
    assert loaded.apy_meta["tvl_usd"] == pytest.approx(12_345_678.0)
    assert loaded.fetched_at == pytest.approx(1000.0)

    # Subsequent sync with transient all-None APY preserves previous valid APY/TVL
    rec2 = store.upsert_vault(
        addr,
        snap,
        {"apy": None, "net_apy": None, "tvl_usd": None},
        is_preset=True,
        fetched_at=1300.0,
    )
    assert rec2.apy_meta["apy"] == pytest.approx(0.062)
    assert rec2.apy_meta["tvl_usd"] == pytest.approx(12_345_678.0)

    # Failed attempt records error without touching existing snapshot
    store.record_attempt_error(addr, "429 Too Many Requests")
    loaded_after_err = store.get_latest(addr)
    assert loaded_after_err is not None
    assert loaded_after_err.snapshot == snap
    assert loaded_after_err.last_error == "429 Too Many Requests"


def test_store_history_throttling_and_custom_lru_pruning(tmp_path: Path) -> None:
    store = VaultStore(
        tmp_path / "radar.db",
        max_custom_vaults=2,
        history_interval_seconds=900,
    )
    preset = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    snap = _sample_snapshot(preset)
    summary = HistorySummary(
        tvl_usd=1_000_000.0,
        apy=0.05,
        net_apy=0.048,
        total_score=88.5,
        grade="A",
        t3_ratio=0.0,
        max_utilization=0.84,
    )

    store.upsert_vault(
        preset, snap, {"apy": 0.05, "net_apy": 0.048, "tvl_usd": 1e6},
        is_preset=True, fetched_at=1000.0, history_summary=summary,
    )
    # Within 900s -> should NOT insert duplicate history row
    store.upsert_vault(
        preset, snap, {"apy": 0.05, "net_apy": 0.048, "tvl_usd": 1e6},
        is_preset=True, fetched_at=1500.0, history_summary=summary,
    )
    assert len(store.list_history(preset)) == 1

    # Past 900s -> should insert second history row
    store.upsert_vault(
        preset, snap, {"apy": 0.05, "net_apy": 0.048, "tvl_usd": 1e6},
        is_preset=True, fetched_at=2000.0, history_summary=summary,
    )
    assert len(store.list_history(preset)) == 2

    # Custom vault pruning keeps only newest 2 non-preset vaults (never deletes presets)
    c1 = "0x0000000000000000000000000000000000000001"
    c2 = "0x0000000000000000000000000000000000000002"
    c3 = "0x0000000000000000000000000000000000000003"
    for idx, caddr in enumerate((c1, c2, c3), start=1):
        store.upsert_vault(
            caddr,
            _sample_snapshot(caddr),
            {"apy": 0.04, "net_apy": 0.04, "tvl_usd": 100.0},
            is_preset=False,
            fetched_at=3000.0 + idx,
        )
    assert store.get_latest(c1) is None  # evicted oldest custom vault
    assert store.get_latest(c2) is not None
    assert store.get_latest(c3) is not None
    assert store.get_latest(preset) is not None  # preset untouched


def test_background_refresher_silent_sync_and_custom_rate_limit(tmp_path: Path) -> None:
    store = VaultStore(tmp_path / "radar.db")
    p1 = "0x1111111111111111111111111111111111111111"
    p2 = "0x2222222222222222222222222222222222222222"
    fetch_calls: list[str] = []

    def fake_snapshot(addr: str):
        fetch_calls.append(addr)
        return _sample_snapshot(addr)

    def fake_apy(addr: str):
        return {"apy": 0.07, "net_apy": 0.065, "tvl_usd": 5_000_000.0}

    refresher = BackgroundVaultRefresher(
        store=store,
        preset_addresses=[p1, p2],
        symbol_map={},
        interval_seconds=300,
        stagger_seconds=0.0,
        custom_rate_limit_per_min=1,
        snapshot_fetcher=fake_snapshot,
        apy_fetcher=fake_apy,
    )

    updated = refresher.refresh_stale_presets_once()
    assert updated == 2
    assert fetch_calls == [p1, p2]

    # Second immediate cycle skips fresh presets
    assert refresher.refresh_stale_presets_once() == 0
    assert len(fetch_calls) == 2

    # Reading presets from UI hits SQLite without calling Morpho API
    rec = refresher.get_or_fetch(p1)
    assert rec.vault_address == p1
    assert len(fetch_calls) == 2

    # Custom vault: first lookup allowed, second different custom within 60s rate-limited
    c1 = "0x9999999999999999999999999999999999999991"
    c2 = "0x9999999999999999999999999999999999999992"
    assert refresher.get_or_fetch(c1).vault_address == c1
    assert refresher.get_or_fetch(c1).vault_address == c1  # served from SQLite cache
    with pytest.raises(CustomFetchRateLimitError):
        refresher.get_or_fetch(c2)

    # Background thread starts and stops cleanly
    refresher.start()
    time.sleep(0.05)
    refresher.stop(timeout=2.0)
