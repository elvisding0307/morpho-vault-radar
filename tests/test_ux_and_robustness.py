"""Tests for human-readable reporting + REST position-fetch robustness.

Covers: humanize_amount formatting, loan symbol/decimals capture in
_parse_rest_vault_snapshot, shared _get_json retry, REST API limit
clamp, and market-wide/coverage wording in the markdown brief.
"""
import httpx
import pytest

from mvcf.fetch import (
    _API_FIRST_MAX,
    _get_json,
    _parse_rest_vault_snapshot,
    fetch_positions,
)
from mvcf.report import as_markdown, humanize_amount
from mvcf.state import BorrowerPosition, MarketState, VaultSnapshot


def _market(mid: str = "0xM1") -> MarketState:
    return MarketState(
        market_id=mid, block=0, timestamp=0,
        collateral_token="0xcoll", loan_token="0xloan",
        total_supply_assets=1_000_000, total_borrow_assets=500_000,
        total_collateral_assets=2_000_000, oracle_price_36dec=10**36,
        lltv_wad=860_000_000_000_000_000, supply_cap=0,
    )


# --- humanize_amount ---

@pytest.mark.parametrize(
    "units,decimals,symbol,expected",
    [
        (95_340_290_886_683, 6, "USDC", "95.34M USDC"),
        (5_000_000_000_000_000, 6, "USDC", "5.00B USDC"),
        (1_500_000, 6, "USDC", "1.50 USDC"),
        (123_456, 6, "USDC", "0.12 USDC"),
        (2_000_000_000_000_000_000, 18, "WETH", "2.00 WETH"),
        (1234, 0, "X", "1,234 units"),
        (0, 6, "USDC", "0.00 USDC"),
    ],
)
def test_humanize_amount(units, decimals, symbol, expected):
    assert humanize_amount(units, decimals, symbol) == expected


# --- _parse_rest_vault_snapshot captures the loan asset symbol/decimals ---

def test_parse_rest_snapshot_captures_loan_symbol_decimals():
    snap = _parse_rest_vault_snapshot(
        vault_address="0xV",
        vault_meta={
            "address": "0xV",
            "last_indexed_block": "999",
            "asset": {"address": "0xL", "symbol": "USDC", "decimals": 6},
        },
        vault_state={"total_assets": "1000000", "total_supply": "1000"},
        allocations=[("0xM1", 0)],
        market_configs={
            "0xm1": {
                "market_id": "0xM1",
                "collateral_token": "0xc",
                "loan_token": "0xL",
                "oracle_address": "0xO",
                "lltv_wad": "860000000000000000",
            }
        },
        market_states={
            "0xm1": {"total_supply_assets": "1000000", "total_borrow_assets": "500000"}
        },
        oracle_prices={"0xo": 10**36},
    )
    assert snap.loan_symbol == "USDC"
    assert snap.loan_decimals == 6
    assert snap.block == 999


# --- _get_json retry parity ---

def test_get_json_retries_5xx_then_succeeds(monkeypatch):
    calls: list[int] = []

    def fake_get(self, url, params=None):
        calls.append(1)
        if len(calls) < 3:
            return httpx.Response(500, json={}, request=httpx.Request("GET", url))
        return httpx.Response(
            200, json={"data": {"ok": True}}, request=httpx.Request("GET", url)
        )

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    monkeypatch.setattr("mvcf.fetch.time.sleep", lambda _s: None)
    with httpx.Client() as client:
        data = _get_json(client, "/v0/chains")
    assert data == {"data": {"ok": True}}
    assert len(calls) == 3


def test_get_json_surfaces_errors_with_ctx(monkeypatch):
    def fake_get(self, url, params=None):
        return httpx.Response(
            200,
            json={"error": "BAD_REQUEST", "message": "bad"},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    with httpx.Client() as client, pytest.raises(ValueError, match="for depositors"):
        _get_json(client, "/v0/vaults-v1/1:0xV/positions", ctx="depositors")


# --- fetch_positions clamps `limit` to the Morpho REST API ceiling ---

def test_fetch_positions_clamps_limit_to_api_max(monkeypatch):
    seen_limits: list[int] = []

    def fake_get(self, url, params=None):
        if params and "limit" in params:
            seen_limits.append(int(params["limit"]))
        return httpx.Response(
            200, json={"data": []},
            request=httpx.Request("GET", url),
        )

    monkeypatch.setattr(httpx.Client, "get", fake_get)
    fetch_positions("0xV", ["0xM1"], top_n_depositors=9999, max_borrowers=9999)
    assert len(seen_limits) >= 2
    assert all(lim <= _API_FIRST_MAX for lim in seen_limits)


# --- markdown brief: humanized total + market-wide/coverage wording ---

def test_markdown_humanizes_and_flags_market_wide():
    snap = VaultSnapshot(
        vault_address="0xBEEF01735c132Ada46AA9aA4c54623cAA92A64CB",
        block=0, timestamp=0,
        total_assets=95_340_290_886_683, total_shares=100,
        loan_symbol="USDC", loan_decimals=6,
        top_depositors=[("0xa", 40)],
        markets=[_market()],
        borrowers=[BorrowerPosition(
            market_id="0xM1", borrower="0xc", collateral=2_000_000, debt_assets=500_000
        )],
    )
    md = as_markdown(snap, [])
    assert "95.34M USDC" in md
    assert "market-wide" in md
    assert "100.0% of" in md
