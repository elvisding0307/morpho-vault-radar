import type { ApyMeta } from "../engine/types";

export function formatTime(ms: number): string {
  const d = new Date(ms);
  return d.toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function shortAddr(addr: string): string {
  return addr.length > 12 ? `${addr.slice(0, 6)}...${addr.slice(-4)}` : addr;
}

export function formatApy(apyMeta: ApyMeta): string {
  const { apy, netApy } = apyMeta;
  if (apy === null) return "N/A";
  let str = `${(apy * 100).toFixed(2)}%`;
  if (netApy !== null && Math.abs(netApy - apy) >= 1e-4) {
    str += ` (${(netApy * 100).toFixed(2)}%)`;
  }
  return str;
}

export function formatTvlUsd(tvlUsd: number | null): string {
  if (tvlUsd === null) return "N/A";
  if (tvlUsd >= 1e9) return `$${(tvlUsd / 1e9).toFixed(2)}B`;
  if (tvlUsd >= 1e6) return `$${(tvlUsd / 1e6).toFixed(2)}M`;
  if (tvlUsd >= 1e3) return `$${(tvlUsd / 1e3).toFixed(1)}K`;
  return `$${tvlUsd.toFixed(0)}`;
}
