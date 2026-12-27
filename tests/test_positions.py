"""Offline tests for Morpho REST v0 position enrichment (depositors + borrowers)."""
import httpx
import pytest

from mvcf.fetch import _enrich_positions, fetch_positions
from mvcf.state import MarketState, VaultSnapshot


def _market(mid: str) -> MarketState:
    return MarketState(
        market_id=mid, block=0, timestamp=0,
        collateral_token="0xcoll", loan_token="0xloan",
        total_supply_assets=1000, total_borrow_assets=500,
        total_collateral_assets=0, oracle_price_36dec=10**36,
        lltv_wad=860_000_000_000_000_000, supply_cap=0,
    )


def _routed_get(self, url, params=None):
    if "/positions" in url:
        body = {
            "data": [
                {"user_address": "0xaaa", "shares": "100"},
                {"user_address": "0xbbb", "shares": "40"},
            ]
        }
    else:
        body = {
            "data": [
                {
                    "borrower_address": "0xccc",
                    "market_id": "0xM1",
                    "collateral_assets": "2000",
                    "borrow_assets": "500",
                }
            ]
        }
    return httpx.Response(200, json=body, request=httpx.Request("GET", url))


def test_fetch_positions_parses_depositors_and_borrowers(monkeypatch):
    monkeypatch.setattr(httpx.Client, "get", _routed_get)
    deps, borrowers = fetch_positions("0xVault", ["0xM1"], chain_id=8453)
    assert deps == [("0xaaa", 100), ("0xbbb", 40)]
    assert len(borrowers) == 1
    b = borrowers[0]
    assert b.market_id == "0xM1" and b.collateral == 2000 and b.debt_assets == 500


def test_fetch_positions_skips_none_fields(monkeypatch):
    def fake_get(self, url, params=None):
        body = {
            "data": [
                {"user_address": "0xaaa", "shares": "10"},
                {"user_address": None, "shares": "5"},
                {"user_address": "0xccc", "shares": None},
            ]
        }
        return httpx.Response(200, json=body, request=httpx.Request("GET", url))

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    deps, borrowers = fetch_positions("0xVault", [])
    assert deps == [("0xaaa", 10)]
    assert borrowers == []


def test_enrich_positions_degrades_gracefully_on_error(monkeypatch):
    def boom(self, url, params=None):
        raise httpx.ConnectError("upstream down")

    monkeypatch.setattr(httpx.Client, "get", boom)
    monkeypatch.setattr("mvcf.fetch.time.sleep", lambda *_: None)
    snap = VaultSnapshot(
        vault_address="0xVault", block=0, timestamp=0,
        total_assets=1000, total_shares=1000, markets=[_market("0xM1")],
    )
    with pytest.warns(UserWarning):
        out = _enrich_positions(snap)
    assert out.top_depositors == [] and out.borrowers == []
    assert out.markets == snap.markets
