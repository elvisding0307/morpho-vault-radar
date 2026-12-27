import type { UIText } from "../data/i18n";
import { humanizeAmount, marketLltv, marketUtilization } from "../engine/detectors";
import { classifyCollateralTier } from "../engine/scoring";
import type { VaultRecord } from "../engine/types";
import { shortAddr } from "../utils/format";

interface Props {
  record: VaultRecord;
  utilBandPct: number;
  t: UIText;
}

export function MarketsTable({ record, utilBandPct, t }: Props) {
  const { markets, loanDecimals, loanSymbol } = record.snapshot;
  if (markets.length === 0) return null;

  const sorted = [...markets].sort((a, b) =>
    b.totalSupplyAssets > a.totalSupplyAssets
      ? 1
      : b.totalSupplyAssets < a.totalSupplyAssets
        ? -1
        : 0,
  );

  return (
    <section className="card">
      <h2 className="section-heading">{t.marketsHeader}</h2>
      <p className="section-caption">{t.marketsCaption}</p>
      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>{t.colCollateral}</th>
              <th>{t.colTier}</th>
              <th>{t.colMarketId}</th>
              <th>{t.colSupply}</th>
              <th>{t.colBorrow}</th>
              <th>{t.colIdle}</th>
              <th>{t.colUtil}</th>
              <th>{t.colLltv}</th>
              <th>{t.colCap}</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((m) => {
              const sym = record.symbolMap[m.collateralToken.toLowerCase()];
              const tier = classifyCollateralTier(sym);
              const tierLabel = tier === 1 ? t.tier1 : tier === 2 ? t.tier2 : t.tier3;
              const idle =
                m.totalSupplyAssets > m.totalBorrowAssets
                  ? m.totalSupplyAssets - m.totalBorrowAssets
                  : 0n;
              const util = marketUtilization(m);
              const utilStr = Number.isFinite(util) ? `${(util * 100).toFixed(1)}%` : "∞";
              return (
                <tr key={m.marketId}>
                  <td>
                    <strong>{sym ?? shortAddr(m.collateralToken)}</strong>
                    {sym && (
                      <span
                        className="mono"
                        style={{
                          marginLeft: 6,
                          fontSize: 11,
                          color: "var(--text-muted)",
                        }}
                      >
                        {shortAddr(m.collateralToken)}
                      </span>
                    )}
                  </td>
                  <td>
                    <span className={`tier-pill tier-${tier}`}>{tierLabel}</span>
                  </td>
                  <td className="mono" style={{ color: "var(--text-muted)" }}>
                    {m.marketId.slice(0, 10)}...{m.marketId.slice(-6)}
                  </td>
                  <td className="mono">
                    {humanizeAmount(m.totalSupplyAssets, loanDecimals, loanSymbol)}
                  </td>
                  <td className="mono">
                    {humanizeAmount(m.totalBorrowAssets, loanDecimals, loanSymbol)}
                  </td>
                  <td className="mono">{humanizeAmount(idle, loanDecimals, loanSymbol)}</td>
                  <td
                    className="mono"
                    style={{
                      fontWeight: util > utilBandPct / 100 ? 700 : 500,
                      color:
                        util > 1.0
                          ? "#ef4444"
                          : util > utilBandPct / 100
                            ? "#f59e0b"
                            : undefined,
                    }}
                  >
                    {utilStr}
                  </td>
                  <td className="mono">{(marketLltv(m) * 100).toFixed(1)}%</td>
                  <td className="mono">{humanizeAmount(m.supplyCap, loanDecimals, loanSymbol)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
