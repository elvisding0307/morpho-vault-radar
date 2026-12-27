"""Live fetch utilities for Morpho MetaMorpho vault state (Morpho REST v0/v1 API).

This module wraps the public Morpho Read REST API (`https://api.morpho.org`)
into our `VaultSnapshot` domain model. It is kept SEPARATE from `detectors.py`
so the test suite can run fully offline against checked-in fixtures.

Multi-chain & Vault V1/V2 support:
  - Accepts any Morpho-supported `chain_id` (e.g. 1=Ethereum, 8453=Base,
    42161=Arbitrum One) using `{chain_id}:{address_or_market_id}` selectors.
  - Auto-detects Vault V1 (`/v0/vaults-v1/...`) and Vault V2
    (`/v0/vaults-v2/...` + `/v1/vaults-v2/...`) transparently.
  - Caches immutable on-chain market configurations and token metadata in memory
    and fetches dynamic per-market states/oracles/borrowers concurrently with
    bounded 429/5xx retry.
"""

from __future__ import annotations

import json
import os
import threading
import time
import warnings
from collections.abc import Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import httpx

from .state import BorrowerPosition, MarketState, VaultHistory, VaultSnapshot

MORPHO_API_BASE = "https://api.morpho.org"
_ZERO_ADDRESS = "0x0000000000000000000000000000000000000000"

# Supported chain metadata for convenience (any Morpho chain_id works in fetch calls).
SUPPORTED_CHAINS: dict[int, dict[str, str]] = {
    1: {
        "name": "Ethereum",
        "name_zh": "以太坊主网 (Ethereum)",
        "slug": "ethereum",
        "explorer_address_url": "https://etherscan.io/address/{address}",
        "morpho_vault_url": "https://app.morpho.org/ethereum/vault/{address}",
    },
    8453: {
        "name": "Base",
        "name_zh": "Base",
        "slug": "base",
        "explorer_address_url": "https://basescan.org/address/{address}",
        "morpho_vault_url": "https://app.morpho.org/base/vault/{address}",
    },
    42161: {
        "name": "Arbitrum One",
        "name_zh": "Arbitrum One",
        "slug": "arbitrum",
        "explorer_address_url": "https://arbiscan.io/address/{address}",
        "morpho_vault_url": "https://app.morpho.org/arbitrum/vault/{address}",
    },
}

# Morpho REST list routes cap `limit` at 1000.
_API_LIMIT_MAX = 1000
_API_FIRST_MAX = _API_LIMIT_MAX  # backward-compatible alias

# Bounded retry backoff on 429 / 5xx / transport errors.
_BACKOFFS = (1.0, 2.0, 4.0)
_MAX_CONCURRENT_REQUESTS = 6

# Thread-safe in-memory caches for immutable on-chain metadata.
_META_CACHE_LOCK = threading.Lock()
_MARKET_CONFIG_CACHE: dict[str, dict[str, Any]] = {}
_TOKEN_META_CACHE: dict[str, dict[str, Any]] = {}
_VAULT_VERSION_CACHE: dict[str, str] = {}
_META_CACHE_MAX = 4096


def clear_metadata_caches() -> None:
    """Clear immutable metadata caches (mainly useful in tests)."""
    with _META_CACHE_LOCK:
        _MARKET_CONFIG_CACHE.clear()
        _TOKEN_META_CACHE.clear()
        _VAULT_VERSION_CACHE.clear()


def _auth_headers() -> dict[str, str]:
    headers = {"Accept": "application/json"}
    api_key = os.environ.get("MORPHO_API_KEY")
    if api_key:
        headers["x-api-key"] = api_key
    return headers


def _make_client(timeout: float) -> httpx.Client:
    limits = httpx.Limits(max_connections=12, max_keepalive_connections=12)
    return httpx.Client(timeout=timeout, headers=_auth_headers(), limits=limits)


def _get_json(
    client: httpx.Client,
    path: str,
    *,
    params: Any = None,
    retry: bool = True,
    ctx: str = "",
    allow_404: bool = False,
) -> dict[str, Any] | None:
    """GET a Morpho REST JSON endpoint with bounded 429/5xx/transport retry."""
    url = f"{MORPHO_API_BASE}{path}" if path.startswith("/") else path
    backoffs = _BACKOFFS if retry else ()
    last_exc: Exception | None = None
    for attempt, sleep_s in enumerate((0.0, *backoffs)):
        if sleep_s > 0:
            time.sleep(sleep_s)
        try:
            resp = client.get(url, params=params)
            if allow_404 and resp.status_code == 404:
                return None
            if resp.status_code == 429 or 500 <= resp.status_code < 600:
                last_exc = httpx.HTTPStatusError(
                    f"Morpho REST API returned {resp.status_code} "
                    f"(attempt {attempt + 1}/{len(backoffs) + 1})",
                    request=resp.request,
                    response=resp,
                )
                continue
            resp.raise_for_status()
            payload = resp.json()
        except httpx.TransportError as exc:
            last_exc = exc
            continue
        if not isinstance(payload, dict):
            where = f" for {ctx}" if ctx else ""
            raise ValueError(f"Morpho REST API returned non-object payload{where}: {payload!r}")
        if payload.get("error") and "data" not in payload:
            where = f" for {ctx}" if ctx else ""
            raise ValueError(
                f"Morpho REST API returned error{where}: "
                f"{payload.get('message') or payload.get('error')!r}"
            )
        return payload
    assert last_exc is not None
    raise last_exc


def _detect_and_fetch_vault_meta(
    client: httpx.Client,
    vault_address: str,
    chain_id: int,
) -> tuple[str, dict[str, Any]]:
    """Return `(vault_version, vault_meta_dict)` for V1 or V2 MetaMorpho vault."""
    selector = f"{chain_id}:{vault_address}"
    cache_key = f"{chain_id}:{vault_address.lower()}"
    with _META_CACHE_LOCK:
        cached_ver = _VAULT_VERSION_CACHE.get(cache_key)

    order = [cached_ver, "v1", "v2"] if cached_ver else ["v1", "v2"]
    seen: set[str] = set()
    for ver in order:
        if not ver or ver in seen:
            continue
        seen.add(ver)
        res = _get_json(
            client,
            f"/v0/vaults-{ver}/{selector}",
            allow_404=True,
            ctx=f"vault-{ver} {selector}",
        )
        if res is not None and isinstance(res.get("data"), dict):
            with _META_CACHE_LOCK:
                if len(_VAULT_VERSION_CACHE) < _META_CACHE_MAX:
                    _VAULT_VERSION_CACHE[cache_key] = ver
            return ver, res["data"]

    raise ValueError(f"Vault {vault_address} not found on chain {chain_id} (checked V1 and V2)")


def _extract_allocations(
    vault_version: str,
    alloc_payload: dict[str, Any] | None,
) -> list[tuple[str, int]]:
    """Extract `(market_id, supply_cap)` pairs from V1 or V2 allocations payload."""
    data = (alloc_payload or {}).get("data") or {}
    raw_allocs = data.get("allocations") or []
    caps_by_market: dict[str, int] = {}

    if vault_version == "v1":
        for item in raw_allocs:
            mid = item.get("market_id")
            if not mid:
                continue
            cap = int(item.get("supply_cap") or 0)
            caps_by_market[mid] = max(caps_by_market.get(mid, 0), cap)
    else:
        # Vault V2 wraps Blue market allocations inside adapter caps (`cap_type == "market_v1"`).
        for adapter in raw_allocs:
            for cap_item in adapter.get("caps") or []:
                mid = cap_item.get("market_id")
                if not mid:
                    continue
                cap = int(cap_item.get("absolute_cap") or 0)
                caps_by_market[mid] = max(caps_by_market.get(mid, 0), cap)

    return list(caps_by_market.items())


def _fetch_market_configs(
    client: httpx.Client,
    chain_id: int,
    market_ids: list[str],
) -> dict[str, dict[str, Any]]:
    """Batch-fetch immutable Blue market configs via `/v0/blue/markets?market_selectors=...`."""
    configs: dict[str, dict[str, Any]] = {}
    missing: list[str] = []
    with _META_CACHE_LOCK:
        for mid in market_ids:
            key = f"{chain_id}:{mid.lower()}"
            if key in _MARKET_CONFIG_CACHE:
                configs[mid.lower()] = _MARKET_CONFIG_CACHE[key]
            else:
                missing.append(mid)

    # Batch up to 50 selectors per GET to keep query strings compact.
    for start in range(0, len(missing), 50):
        chunk = missing[start : start + 50]
        params: list[tuple[str, str | int]] = [
            ("market_selectors", f"{chain_id}:{mid}") for mid in chunk
        ]
        params.append(("limit", max(len(chunk), 10)))
        res = _get_json(
            client,
            "/v0/blue/markets",
            params=params,
            ctx=f"markets batch chain={chain_id}",
        )
        items = (res or {}).get("data") or []
        with _META_CACHE_LOCK:
            for m in items:
                mid = m.get("market_id")
                if not mid:
                    continue
                low = mid.lower()
                configs[low] = m
                if len(_MARKET_CONFIG_CACHE) < _META_CACHE_MAX:
                    _MARKET_CONFIG_CACHE[f"{chain_id}:{low}"] = m

    return configs


def _parse_rest_vault_snapshot(
    *,
    vault_address: str,
    vault_meta: dict[str, Any],
    vault_state: dict[str, Any],
    allocations: list[tuple[str, int]],
    market_configs: dict[str, dict[str, Any]],
    market_states: dict[str, dict[str, Any]],
    oracle_prices: dict[str, int],
    block_override: int | None = None,
) -> VaultSnapshot:
    """Assemble a validated `VaultSnapshot` from Morpho REST v0/v1 responses."""
    raw_block = (
        block_override
        if block_override is not None
        else int(
            vault_state.get("last_indexed_block")
            or vault_meta.get("last_indexed_block")
            or 0
        )
    )
    asset = vault_meta.get("asset") or {}
    loan_symbol = str(asset.get("symbol") or "")
    loan_decimals = int(asset.get("decimals") or 0)
    vault_ts = int(vault_state.get("last_accrual_timestamp") or 0)

    markets: list[MarketState] = []
    for mid, supply_cap in allocations:
        cfg = market_configs.get(mid.lower())
        if not cfg:
            continue
        coll_token = str(cfg.get("collateral_token") or "")
        loan_token = str(cfg.get("loan_token") or "")
        # Idle markets have zero/missing collateral token; skip them.
        if not coll_token or coll_token.lower() == _ZERO_ADDRESS or not loan_token:
            continue
        lltv = int(cfg.get("lltv_wad") or 0)
        if not (0 < lltv < 10**18):
            continue

        oracle_addr = str(cfg.get("oracle_address") or "").lower()
        oracle_price = int(oracle_prices.get(oracle_addr, 0) or 0)
        if oracle_price <= 0:
            warnings.warn(
                f"Skipping market {mid!r}: "
                f"oracle price is {oracle_price!r} (zero/missing). "
                "This usually means the oracle is unset, paused, or the API "
                "is returning a stub. Inspect the oracle contract before "
                "trusting any detector output for this vault.",
                stacklevel=2,
            )
            continue

        mstate = market_states.get(mid.lower()) or {}
        m_block = int(mstate.get("last_indexed_block") or raw_block or 0)
        m_ts = int(mstate.get("last_accrual_timestamp") or vault_ts or 0)
        markets.append(
            MarketState(
                market_id=str(cfg.get("market_id") or mid),
                block=m_block,
                timestamp=m_ts,
                collateral_token=coll_token,
                loan_token=loan_token,
                total_supply_assets=int(mstate.get("total_supply_assets") or 0),
                total_borrow_assets=int(mstate.get("total_borrow_assets") or 0),
                total_collateral_assets=int(mstate.get("total_collateral_assets") or 0),
                oracle_price_36dec=oracle_price,
                lltv_wad=lltv,
                supply_cap=supply_cap,
            )
        )

    return VaultSnapshot(
        vault_address=str(vault_meta.get("address") or vault_address),
        block=raw_block,
        timestamp=vault_ts,
        total_assets=int(vault_state.get("total_assets") or 0),
        total_shares=int(vault_state.get("total_supply") or 0) or 1,
        loan_symbol=loan_symbol,
        loan_decimals=loan_decimals,
        top_depositors=[],
        markets=markets,
        borrowers=[],
    )


def fetch_vault_snapshot(
    vault_address: str,
    *,
    chain_id: int = 1,
    block: int | None = None,
    timeout: float = 30.0,
    fetch_positions: bool = True,
) -> VaultSnapshot:
    """Fetch the current state of one MetaMorpho V1 or V2 vault via Morpho REST API.

    Args:
        vault_address: 0x-prefixed vault contract address.
        chain_id: EVM chain ID (1=Ethereum, 8453=Base, 42161=Arbitrum One, etc.).
        block: optional block number override stamped into metadata; when omitted,
            uses the real `last_indexed_block` returned by the Morpho REST API.
        timeout: HTTP request timeout in seconds.
        fetch_positions: if True (default), also fetch top depositors and
            per-market borrower positions (best-effort).
    """
    selector = f"{chain_id}:{vault_address}"
    with _make_client(timeout) as client:
        vault_version, vault_meta = _detect_and_fetch_vault_meta(
            client, vault_address, chain_id
        )
        state_path = (
            f"/v0/vaults-v1/{selector}/state"
            if vault_version == "v1"
            else f"/v1/vaults-v2/{selector}/state"
        )
        alloc_path = f"/v0/vaults-{vault_version}/{selector}/allocations"

        with ThreadPoolExecutor(max_workers=2) as pool:
            f_state = pool.submit(_get_json, client, state_path, ctx=f"vault state {selector}")
            f_alloc = pool.submit(_get_json, client, alloc_path, ctx=f"vault allocations {selector}")
            state_res = f_state.result()
            alloc_res = f_alloc.result()

        vault_state = (state_res or {}).get("data") or {}
        allocations = _extract_allocations(vault_version, alloc_res)
        market_ids = [mid for mid, _ in allocations]

        market_configs = (
            _fetch_market_configs(client, chain_id, market_ids) if market_ids else {}
        )

        # Identify active non-idle markets and unique oracle addresses to query concurrently.
        active_mids: list[str] = []
        unique_oracles: list[str] = []
        seen_oracles: set[str] = set()
        for mid in market_ids:
            cfg = market_configs.get(mid.lower())
            if not cfg:
                continue
            coll = str(cfg.get("collateral_token") or "")
            if not coll or coll.lower() == _ZERO_ADDRESS:
                continue
            lltv = int(cfg.get("lltv_wad") or 0)
            if not (0 < lltv < 10**18):
                continue
            active_mids.append(mid)
            oracle = str(cfg.get("oracle_address") or "")
            if oracle and oracle.lower() != _ZERO_ADDRESS and oracle.lower() not in seen_oracles:
                seen_oracles.add(oracle.lower())
                unique_oracles.append(oracle)

        market_states: dict[str, dict[str, Any]] = {}
        oracle_prices: dict[str, int] = {}

        if active_mids or unique_oracles:
            def _load_mstate(mid: str) -> tuple[str, dict[str, Any]]:
                res = _get_json(
                    client,
                    f"/v0/blue/markets/{chain_id}:{mid}/state",
                    ctx=f"market state {chain_id}:{mid}",
                )
                return mid.lower(), (res or {}).get("data") or {}

            def _load_oracle(oracle: str) -> tuple[str, int]:
                res = _get_json(
                    client,
                    f"/v0/oracles/{chain_id}:{oracle}/state",
                    allow_404=True,
                    ctx=f"oracle {chain_id}:{oracle}",
                )
                raw = ((res or {}).get("data") or {}).get("price")
                return oracle.lower(), int(raw) if raw is not None else 0

            with ThreadPoolExecutor(max_workers=_MAX_CONCURRENT_REQUESTS) as pool:
                m_futures = [pool.submit(_load_mstate, mid) for mid in active_mids]
                o_futures = [pool.submit(_load_oracle, o) for o in unique_oracles]
                for m_fut in m_futures:
                    low_mid, st_data = m_fut.result()
                    market_states[low_mid] = st_data
                for o_fut in o_futures:
                    low_o, price_val = o_fut.result()
                    oracle_prices[low_o] = price_val

        snapshot = _parse_rest_vault_snapshot(
            vault_address=vault_address,
            vault_meta=vault_meta,
            vault_state=vault_state,
            allocations=allocations,
            market_configs=market_configs,
            market_states=market_states,
            oracle_prices=oracle_prices,
            block_override=block,
        )
        if fetch_positions and snapshot.markets:
            snapshot = _enrich_positions(
                snapshot,
                chain_id=chain_id,
                vault_version=vault_version,
                timeout=timeout,
                client=client,
            )
        return snapshot


def fetch_positions(
    vault_address: str,
    market_ids: list[str],
    *,
    chain_id: int = 1,
    vault_version: str = "auto",
    top_n_depositors: int = 25,
    max_borrowers: int = 1000,
    timeout: float = 30.0,
    client: httpx.Client | None = None,
) -> tuple[list[tuple[str, int]], list[BorrowerPosition]]:
    """Fetch a vault's top depositors and per-market borrower positions via REST v0."""
    top_n_depositors = max(1, min(top_n_depositors, _API_LIMIT_MAX))
    max_borrowers = max(1, min(max_borrowers, _API_LIMIT_MAX))
    selector = f"{chain_id}:{vault_address}"

    def _run(c: httpx.Client) -> tuple[list[tuple[str, int]], list[BorrowerPosition]]:
        dep_payload: dict[str, Any] | None = None
        if vault_version in ("v1", "v2"):
            dep_payload = _get_json(
                c,
                f"/v0/vaults-{vault_version}/{selector}/positions",
                params={"limit": top_n_depositors},
                ctx="depositors",
            )
        else:
            dep_payload = _get_json(
                c,
                f"/v0/vaults-v1/{selector}/positions",
                params={"limit": top_n_depositors},
                allow_404=True,
                ctx="depositors-v1",
            )
            if dep_payload is None:
                dep_payload = _get_json(
                    c,
                    f"/v0/vaults-v2/{selector}/positions",
                    params={"limit": top_n_depositors},
                    ctx="depositors-v2",
                )

        dep_items = (dep_payload or {}).get("data") or []
        top_depositors: list[tuple[str, int]] = []
        for it in dep_items:
            addr = it.get("user_address")
            shares = it.get("shares")
            if addr and shares is not None and int(shares) > 0:
                top_depositors.append((str(addr), int(shares)))

        borrowers: list[BorrowerPosition] = []
        if market_ids:
            per_mkt_limit = min(
                _API_LIMIT_MAX,
                max(100, (max_borrowers // max(1, len(market_ids))) * 2),
            )

            def _load_borrowers(mid: str) -> list[BorrowerPosition]:
                res = _get_json(
                    c,
                    f"/v0/blue/markets/{chain_id}:{mid}/borrow-positions",
                    params={"limit": per_mkt_limit},
                    ctx=f"borrowers {chain_id}:{mid}",
                )
                out: list[BorrowerPosition] = []
                for it in (res or {}).get("data") or []:
                    b_addr = it.get("borrower_address")
                    m_id = it.get("market_id") or mid
                    coll = it.get("collateral_assets")
                    debt = it.get("borrow_assets")
                    if b_addr and m_id and coll is not None and debt is not None:
                        debt_int = int(debt)
                        if debt_int > 0:
                            out.append(
                                BorrowerPosition(
                                    market_id=str(m_id),
                                    borrower=str(b_addr),
                                    collateral=int(coll),
                                    debt_assets=debt_int,
                                )
                            )
                return out

            with ThreadPoolExecutor(max_workers=_MAX_CONCURRENT_REQUESTS) as pool:
                for chunk in pool.map(_load_borrowers, market_ids):
                    borrowers.extend(chunk)

            borrowers.sort(key=lambda b: b.debt_assets, reverse=True)
            borrowers = borrowers[:max_borrowers]

        return top_depositors, borrowers

    if client is not None:
        return _run(client)
    with _make_client(timeout) as owned:
        return _run(owned)


def _enrich_positions(
    snapshot: VaultSnapshot,
    *,
    chain_id: int = 1,
    vault_version: str = "auto",
    timeout: float = 30.0,
    client: httpx.Client | None = None,
) -> VaultSnapshot:
    """Return a copy of `snapshot` with `top_depositors` + `borrowers` populated."""
    try:
        top_depositors, borrowers = fetch_positions(
            snapshot.vault_address,
            [m.market_id for m in snapshot.markets],
            chain_id=chain_id,
            vault_version=vault_version,
            timeout=timeout,
            client=client,
        )
    except Exception as exc:  # noqa: BLE001 - position enrichment is non-critical
        warnings.warn(
            f"Position enrichment failed ({exc!r}); returning the vault/market "
            "snapshot without depositor/borrower detail.",
            stacklevel=2,
        )
        return snapshot

    # Backfill per-market total_collateral_assets from observed borrowers when REST market state omits it.
    coll_by_market: dict[str, int] = {}
    for b in borrowers:
        k = b.market_id.lower()
        coll_by_market[k] = coll_by_market.get(k, 0) + b.collateral

    updated_markets = [
        m.model_copy(update={"total_collateral_assets": coll_by_market[m.market_id.lower()]})
        if m.total_collateral_assets == 0 and m.market_id.lower() in coll_by_market
        else m
        for m in snapshot.markets
    ]
    return snapshot.model_copy(
        update={
            "top_depositors": top_depositors,
            "borrowers": borrowers,
            "markets": updated_markets,
        }
    )


def fetch_token_symbols(
    chain_id: int,
    token_addresses: Iterable[str],
    *,
    timeout: float = 15.0,
) -> dict[str, str]:
    """Resolve ERC-20 symbols on any Morpho chain via `/v0/tokens/{chain}:{addr}` with caching."""
    result: dict[str, str] = {}
    missing: list[str] = []
    seen: set[str] = set()

    with _META_CACHE_LOCK:
        for addr in token_addresses:
            if not addr:
                continue
            low = addr.lower()
            if low == _ZERO_ADDRESS or low in seen:
                continue
            seen.add(low)
            key = f"{chain_id}:{low}"
            cached = _TOKEN_META_CACHE.get(key)
            if cached is not None:
                sym = cached.get("symbol")
                if sym:
                    result[low] = str(sym)
            else:
                missing.append(addr)

    if not missing:
        return result

    with _make_client(timeout) as client:
        def _load_token(addr: str) -> tuple[str, dict[str, Any] | None]:
            try:
                res = _get_json(
                    client,
                    f"/v0/tokens/{chain_id}:{addr}",
                    allow_404=True,
                    retry=False,
                    ctx=f"token {chain_id}:{addr}",
                )
                return addr.lower(), (res or {}).get("data")
            except Exception:  # noqa: BLE001
                return addr.lower(), None

        with ThreadPoolExecutor(max_workers=_MAX_CONCURRENT_REQUESTS) as pool:
            fetched = list(pool.map(_load_token, missing))

    with _META_CACHE_LOCK:
        for low, data in fetched:
            if isinstance(data, dict):
                if len(_TOKEN_META_CACHE) < _META_CACHE_MAX:
                    _TOKEN_META_CACHE[f"{chain_id}:{low}"] = data
                sym = data.get("symbol")
                if sym:
                    result[low] = str(sym)

    return result


def fetch_vault_apy_and_tvl(
    vault_address: str,
    *,
    chain_id: int = 1,
    timeout: float = 15.0,
) -> dict[str, float | None]:
    """Fetch live APY, net APY, and TVL USD for a V1 or V2 vault via Morpho REST API."""
    selector = f"{chain_id}:{vault_address}"
    try:
        with _make_client(timeout) as client:
            ver, vmeta = _detect_and_fetch_vault_meta(client, vault_address, chain_id)
            apy_path = (
                f"/v0/vaults-v1/{selector}/apy-averages"
                if ver == "v1"
                else f"/v1/vaults-v2/{selector}/apy-averages"
            )
            state_path = (
                f"/v0/vaults-v1/{selector}/state"
                if ver == "v1"
                else f"/v1/vaults-v2/{selector}/state"
            )

            apy_res = _get_json(
                client,
                apy_path,
                params={"lookback": "six_hours"},
                allow_404=True,
                ctx=f"apy {selector}",
            )
            apy_data = (apy_res or {}).get("data") or {}
            raw_apy = apy_data.get("apy")
            if raw_apy is None:
                apy_res_1d = _get_json(
                    client,
                    apy_path,
                    params={"lookback": "one_day"},
                    allow_404=True,
                    ctx=f"apy-1d {selector}",
                )
                apy_data = (apy_res_1d or {}).get("data") or {}
                raw_apy = apy_data.get("apy")

            net_apy: float | None = float(raw_apy) if raw_apy is not None else None
            # Derive gross APY when a performance fee is configured; otherwise match net_apy.
            fee_wad_raw = vmeta.get("fee_wad") or vmeta.get("performance_fee_wad") or 0
            fee_frac = int(fee_wad_raw) / 1e18
            if net_apy is not None and 0.0 < fee_frac < 0.99:
                gross_apy: float | None = net_apy / (1.0 - fee_frac)
            else:
                gross_apy = net_apy

            tvl_usd: float | None = None
            state_res = _get_json(
                client,
                state_path,
                allow_404=True,
                ctx=f"state-tvl {selector}",
            )
            state_data = (state_res or {}).get("data") or {}
            total_assets_raw = state_data.get("total_assets")
            asset = vmeta.get("asset") or {}
            asset_addr = asset.get("address")
            decimals = int(asset.get("decimals") or 0)
            if total_assets_raw is not None and asset_addr and decimals > 0:
                price_res = _get_json(
                    client,
                    f"/v0/tokens/{chain_id}:{asset_addr}/price",
                    allow_404=True,
                    ctx=f"token-price {chain_id}:{asset_addr}",
                )
                price_val = ((price_res or {}).get("data") or {}).get("price")
                if price_val is not None:
                    tvl_usd = (int(total_assets_raw) / (10**decimals)) * float(price_val)

            return {
                "apy": gross_apy,
                "net_apy": net_apy,
                "tvl_usd": tvl_usd,
            }
    except Exception:  # noqa: BLE001
        return {"apy": None, "net_apy": None, "tvl_usd": None}


# --- Offline fixture loader (used by tests + notebook reproducibility) ---


def load_fixture(name: str) -> VaultSnapshot:
    """Load a checked-in snapshot fixture by file name."""
    fixtures_dir = Path(__file__).resolve().parent.parent.parent / "data" / "fixtures"
    path = fixtures_dir / f"{name}.json"
    raw = json.loads(path.read_text())
    markets = [MarketState(**m) for m in raw["markets"]]
    borrowers = [BorrowerPosition(**b) for b in raw["borrowers"]]
    return VaultSnapshot(
        vault_address=raw["vault_address"],
        block=raw["block"],
        timestamp=raw["timestamp"],
        total_assets=raw["total_assets"],
        total_shares=raw["total_shares"],
        loan_symbol=raw.get("loan_symbol", ""),
        loan_decimals=raw.get("loan_decimals", 0),
        top_depositors=[tuple(t) for t in raw["top_depositors"]],
        markets=markets,
        borrowers=borrowers,
    )


def load_history(name: str) -> VaultHistory:
    """Load a multi-snapshot replay fixture."""
    fixtures_dir = Path(__file__).resolve().parent.parent.parent / "data" / "fixtures"
    index_path = fixtures_dir / f"{name}.json"
    dir_path = fixtures_dir / name

    if index_path.exists():
        raw = json.loads(index_path.read_text())
        snapshots = [load_fixture(s) for s in raw["snapshot_names"]]
        return VaultHistory(vault_address=raw["vault_address"], snapshots=snapshots)

    if dir_path.is_dir():
        snapshots = []
        for child in sorted(dir_path.glob("*.json")):
            rel = child.relative_to(fixtures_dir).with_suffix("")
            snapshots.append(load_fixture(str(rel)))
        if not snapshots:
            raise FileNotFoundError(f"No *.json snapshots found in {dir_path}")
        addrs = {s.vault_address for s in snapshots}
        if len(addrs) != 1:
            raise ValueError(
                f"Snapshots in {dir_path} disagree on vault_address: {addrs}"
            )
        return VaultHistory(vault_address=snapshots[0].vault_address, snapshots=snapshots)

    raise FileNotFoundError(
        f"No history fixture named '{name}' (looked for "
        f"{index_path} and {dir_path}/)"
    )
