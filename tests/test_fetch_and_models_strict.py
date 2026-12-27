"""Tests for model strictness and Morpho REST v0/v1 fetcher hardening:

  - Pydantic models reject extra fields (`extra="forbid"`).
  - `fetch._parse_rest_vault_snapshot` skips markets with zero oracle price
    (no silent substitution).
  - `fetch.fetch_vault_snapshot` supports both Vault V1 and Vault V2 across
    chains (Ethereum, Base, Arbitrum) and surfaces API errors clearly.
  - `fetch.fetch_vault_snapshot` retries 429 / 5xx and surfaces the last
    error after retries exhaust.
  - `fetch.load_history` works against a directory of snapshot files.
  - `synthetic.generate_synthetic_vault` produces unique depositor addresses.
"""

from __future__ import annotations

import json
import warnings
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError

from mvcf.fetch import (
    _parse_rest_vault_snapshot,
    clear_metadata_caches,
    fetch_vault_snapshot,
    load_history,
)
from mvcf.state import BorrowerPosition, MarketState, VaultSnapshot
from mvcf.synthetic import generate_synthetic_vault

# ------------------------------------------------------------------
# extra="forbid" - typo'd fixture keys must fail loudly
# ------------------------------------------------------------------


def test_market_state_rejects_unknown_field():
    with pytest.raises(ValidationError):
        MarketState(
            market_id="0xabc",
            block=1,
            timestamp=1000,
            collateral_token="0xC",
            loan_token="0xL",
            total_supply_assets=1_000_000_000,
            total_borrow_assets=500_000_000,
            total_collateral_assets=10**21,
            oracle_price_36dec=10**36,
            lltv_wad=860 * 10**15,
            supply_cap=2_000_000_000,
            total_assests=999,  # typo
        )


def test_borrower_position_rejects_unknown_field():
    with pytest.raises(ValidationError):
        BorrowerPosition(
            market_id="0xabc",
            borrower="0xb1",
            collateral=10**18,
            debt_assets=1000,
            colateral=999,  # typo
        )


def test_vault_snapshot_rejects_unknown_field():
    with pytest.raises(ValidationError):
        VaultSnapshot(
            vault_address="0xv1",
            block=1,
            timestamp=1,
            total_assets=1,
            total_shares=1,
            markets=[],
            borrowers=[],
            total_assests=999,  # typo from the audit
        )


# ------------------------------------------------------------------
# Oracle price zero -> market skipped with warning (no silent 1)
# ------------------------------------------------------------------


def _rest_fixtures(*, oracle_price: int, chain_id: int = 1) -> dict:
    return {
        "vault_meta": {
            "chain_id": chain_id,
            "address": "0xVault",
            "last_indexed_block": "26715831",
            "asset": {"address": "0xL", "symbol": "USDC", "decimals": 6},
        },
        "vault_state": {
            "total_assets": "1000000000",
            "total_supply": "1000000000",
            "last_indexed_block": "26715831",
        },
        "allocations": [("0xMkt", 2_000_000_000)],
        "market_configs": {
            "0xmkt": {
                "market_id": "0xMkt",
                "collateral_token": "0xC",
                "loan_token": "0xL",
                "oracle_address": "0xOracle",
                "lltv_wad": str(860 * 10**15),
            }
        },
        "market_states": {
            "0xmkt": {
                "last_indexed_block": "26715831",
                "last_accrual_timestamp": 1798300000,
                "total_supply_assets": "1000000000",
                "total_borrow_assets": "500000000",
            }
        },
        "oracle_prices": {"0xoracle": oracle_price},
    }


def test_parse_rest_snapshot_skips_zero_oracle_price_with_warning():
    f = _rest_fixtures(oracle_price=0)
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        snap = _parse_rest_vault_snapshot(vault_address="0xVault", **f)
    assert snap.markets == []
    assert snap.block == 26715831
    assert any("oracle price" in str(w.message) for w in caught)


def test_parse_rest_snapshot_keeps_nonzero_oracle_price():
    f = _rest_fixtures(oracle_price=10**36)
    snap = _parse_rest_vault_snapshot(vault_address="0xVault", **f)
    assert len(snap.markets) == 1
    assert snap.markets[0].oracle_price_36dec == 10**36
    assert snap.block == 26715831


# ------------------------------------------------------------------
# REST error payload & V1/V2 multi-chain routing
# ------------------------------------------------------------------


def test_fetch_raises_on_rest_error_payload(monkeypatch):
    clear_metadata_caches()

    def fake_get(self, url, params=None):
        req = httpx.Request("GET", url)
        return httpx.Response(
            200,
            json={"error": "BAD_REQUEST", "message": "Invalid vault selector"},
            request=req,
        )

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    with pytest.raises(ValueError, match="REST API returned error"):
        fetch_vault_snapshot("0xVault", chain_id=8453, fetch_positions=False)


def test_fetch_supports_v2_vault_on_arbitrum(monkeypatch):
    clear_metadata_caches()
    seen_urls: list[str] = []

    def fake_get(self, url, params=None):
        seen_urls.append(url)
        req = httpx.Request("GET", url)
        if "/v0/vaults-v1/" in url:
            return httpx.Response(404, json={"error": "Not Found"}, request=req)
        if url.endswith("/v0/vaults-v2/42161:0xArbV2"):
            return httpx.Response(
                200,
                json={
                    "data": {
                        "chain_id": 42161,
                        "address": "0xArbV2",
                        "last_indexed_block": "537049000",
                        "asset": {"address": "0xUSDG", "symbol": "USDG", "decimals": 6},
                    }
                },
                request=req,
            )
        if url.endswith("/v1/vaults-v2/42161:0xArbV2/state"):
            return httpx.Response(
                200,
                json={
                    "data": {
                        "last_indexed_block": "537049001",
                        "total_assets": "59000000000000",
                        "total_supply": "29000000000000000000000000",
                    }
                },
                request=req,
            )
        if url.endswith("/v0/vaults-v2/42161:0xArbV2/allocations"):
            return httpx.Response(
                200,
                json={
                    "data": {
                        "allocations": [
                            {
                                "adapter_kind": "morpho_market_v1_v2",
                                "caps": [
                                    {
                                        "cap_type": "market_v1",
                                        "market_id": "0xArbMkt",
                                        "absolute_cap": "10000000000000",
                                    }
                                ],
                            }
                        ]
                    }
                },
                request=req,
            )
        if url.endswith("/v0/blue/markets"):
            return httpx.Response(
                200,
                json={
                    "data": [
                        {
                            "market_id": "0xArbMkt",
                            "loan_token": "0xUSDG",
                            "collateral_token": "0xsyrupUSDG",
                            "oracle_address": "0xArbOracle",
                            "lltv_wad": "860000000000000000",
                        }
                    ]
                },
                request=req,
            )
        if url.endswith("/v0/blue/markets/42161:0xArbMkt/state"):
            return httpx.Response(
                200,
                json={
                    "data": {
                        "last_indexed_block": "537049001",
                        "total_supply_assets": "10000000000000",
                        "total_borrow_assets": "8000000000000",
                    }
                },
                request=req,
            )
        if url.endswith("/v0/oracles/42161:0xArbOracle/state"):
            return httpx.Response(200, json={"data": {"price": str(10**36)}}, request=req)
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    snap = fetch_vault_snapshot("0xArbV2", chain_id=42161, fetch_positions=False)
    assert snap.vault_address == "0xArbV2"
    assert snap.loan_symbol == "USDG"
    assert snap.block == 537049001
    assert len(snap.markets) == 1
    assert snap.markets[0].market_id == "0xArbMkt"
    assert any("42161:0xArbV2" in u for u in seen_urls)


# ------------------------------------------------------------------
# Retry on 429 / 5xx with bounded backoff
# ------------------------------------------------------------------


def test_fetch_retries_on_500_then_succeeds(monkeypatch):
    clear_metadata_caches()
    calls = {"vault": 0}

    def fake_get(self, url, params=None):
        req = httpx.Request("GET", url)
        if url.endswith("/v0/vaults-v1/1:0xVault"):
            calls["vault"] += 1
            if calls["vault"] < 3:
                return httpx.Response(503, text="upstream", request=req)
            return httpx.Response(
                200,
                json={
                    "data": {
                        "address": "0xVault",
                        "last_indexed_block": "12345",
                        "asset": {"address": "0xL", "symbol": "USDC", "decimals": 6},
                    }
                },
                request=req,
            )
        if url.endswith("/state"):
            return httpx.Response(
                200,
                json={"data": {"total_assets": "1000000000", "total_supply": "1000000000"}},
                request=req,
            )
        if url.endswith("/allocations"):
            return httpx.Response(200, json={"data": {"allocations": []}}, request=req)
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    monkeypatch.setattr("mvcf.fetch.time.sleep", lambda *_: None)

    snap = fetch_vault_snapshot("0xVault", fetch_positions=False)
    assert calls["vault"] == 3
    assert snap.total_assets == 1_000_000_000


def test_fetch_retries_exhaust_and_raises(monkeypatch):
    clear_metadata_caches()
    calls = {"n": 0}

    def fake_get(self, url, params=None):
        req = httpx.Request("GET", url)
        calls["n"] += 1
        return httpx.Response(429, text="rate-limited", request=req)

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    monkeypatch.setattr("mvcf.fetch.time.sleep", lambda *_: None)

    with pytest.raises(httpx.HTTPStatusError, match="429"):
        fetch_vault_snapshot("0xVault")
    # 1 initial + 3 retries
    assert calls["n"] == 4


# ------------------------------------------------------------------
# load_history directory layout
# ------------------------------------------------------------------


def test_load_history_directory_layout(tmp_path, monkeypatch):
    fixtures_root = Path(__file__).resolve().parent.parent / "data" / "fixtures"
    dir_name = "_tmp_history_test"
    dir_path = fixtures_root / dir_name
    dir_path.mkdir(parents=True, exist_ok=True)
    try:
        for block in (100, 200):
            payload = {
                "vault_address": "0xHistVault",
                "block": block,
                "timestamp": 1_000_000 + block,
                "total_assets": 1_000_000,
                "total_shares": 1_000_000,
                "top_depositors": [],
                "markets": [],
                "borrowers": [],
            }
            (dir_path / f"snap_{block}.json").write_text(json.dumps(payload))
        hist = load_history(dir_name)
        assert hist.vault_address == "0xHistVault"
        assert len(hist) == 2
        assert {s.block for s in hist.snapshots} == {100, 200}
    finally:
        for f in dir_path.glob("*.json"):
            f.unlink()
        dir_path.rmdir()


def test_load_history_missing_raises():
    with pytest.raises(FileNotFoundError):
        load_history("definitely_does_not_exist_v05")


# ------------------------------------------------------------------
# Synthetic depositor address uniqueness
# ------------------------------------------------------------------


def test_synthetic_depositors_are_unique():
    snap = generate_synthetic_vault(n_markets=3, n_borrowers=50, seed=7)
    addrs = [a for a, _ in snap.top_depositors]
    assert len(addrs) == len(set(addrs)), (
        f"Synthetic vault produced duplicate depositor addresses: {addrs}"
    )
    for a in addrs:
        assert len(a) == 42, f"Address {a!r} is {len(a)} chars, expected 42"
