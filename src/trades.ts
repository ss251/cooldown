import type { DatabaseSync } from "node:sqlite";
import type { CoinGecko } from "./cg.ts";

// Wallet trades from CoinGecko, one row per pool hop, grouped into the swaps the wallet actually made.
// CoinGecko lists a routed swap as several rows sharing a transaction hash, so rows are merged across pages,
// grouped by transaction and netted per mint; intermediate tokens cancel out and what is left is what the
// wallet paid and received. A transaction with any anomalous row is left out whole.

export const QUOTES = new Map([
  ["So11111111111111111111111111111111111111112", "SOL"],
  ["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "USDC"],
  ["Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", "USDT"],
  ["USD1ttGY1N17NEEHLmELoaybftRBUSErhqYiQzvEmuB", "USD1"],
]);

export type Row = {
  id: string;
  index: number;
  pool: string;
  dex: string;
  time: number;
  tx: string;
  from: string;
  to: string;
  fromAmount: number;
  toAmount: number;
  fromUsd: number;
  toUsd: number;
  anomalous: boolean;
};

export type Swap = { tx: string; time: number; token: string; side: "buy" | "sell"; amount: number; usd: number; pool: string; dex: string };

const DAY = 86400;
const MAX_PAGES = 12;
const LIVE_CACHE_SECS = 3600;

export const parseTrade = (d: any): Row => {
  const a = d.attributes;
  return {
    id: d.id,
    index: Number(String(d.id).split("_")[3]) || 0,
    pool: a.pool_address,
    dex: a.pool_dex,
    time: Math.floor(Date.parse(a.block_timestamp) / 1000),
    tx: a.tx_hash,
    from: a.from_token_address,
    to: a.to_token_address,
    fromAmount: Number(a.from_token_amount),
    toAmount: Number(a.to_token_amount),
    fromUsd: Number(a.price_from_in_usd),
    toUsd: Number(a.price_to_in_usd),
    anomalous: Boolean(a.is_anomalous),
  };
};

// CoinGecko allows at most 30 days per request. Windows are aligned to UTC days so that every window but
// the newest keeps the same bounds all day and can be served from the cache.
export function windows(nowSec: number, days: number) {
  const today = Math.floor(nowSec / DAY) * DAY;
  return Array.from({ length: Math.ceil(days / 30) }, (_, i) => ({
    from: today - (29 + 30 * i) * DAY,
    to: i === 0 ? nowSec : today - (29 + 30 * (i - 1)) * DAY,
  }));
}

export async function fetchTrades(db: DatabaseSync, cg: CoinGecko, wallet: string, days: number, nowSec: number) {
  const rows = new Map<string, Row>();
  let complete = true;
  const cached = db.prepare("SELECT window_to, rows, complete, fetched_at FROM trade_windows WHERE wallet = ? AND window_from = ?");
  const save = db.prepare("INSERT OR REPLACE INTO trade_windows (wallet, window_from, window_to, fetched_at, complete, rows) VALUES (?, ?, ?, ?, ?, ?)");
  const list = windows(nowSec, days);
  for (const [i, { from, to }] of list.entries()) {
    const c = cached.get(wallet, from) as any;
    let got: Row[];
    let done: boolean;
    if (c && (i === 0 ? nowSec - c.fetched_at < LIVE_CACHE_SECS : c.window_to === to)) {
      got = JSON.parse(c.rows);
      done = Boolean(c.complete);
    } else {
      got = [];
      done = false;
      let cursor: string | null = null;
      for (let page = 0; page < MAX_PAGES; page++) {
        const qs = new URLSearchParams({ from: String(from), to: String(to), per_page: "300", include_anomalous: "true" });
        if (cursor) qs.set("cursor", cursor);
        const j = await cg.get(`/onchain/networks/solana/wallets/${wallet}/trades?${qs}`, "wallet_trades");
        for (const d of j.data ?? []) got.push(parseTrade(d));
        cursor = j.meta?.next_cursor ?? null;
        if (!cursor) {
          done = true;
          break;
        }
      }
      save.run(wallet, from, to, nowSec, done ? 1 : 0, JSON.stringify(got));
    }
    complete &&= done;
    for (const r of got) rows.set(r.id, r);
  }
  return { rows: [...rows.values()], complete, from: list[list.length - 1].from };
}

export function toSwaps(rows: Row[]) {
  const byTx = new Map<string, Row[]>();
  for (const r of rows) byTx.set(r.tx, [...(byTx.get(r.tx) ?? []), r]);
  const swaps: Swap[] = [];
  const dropped = { anomalous: 0, quoteOnly: 0, unclear: 0 };
  for (const [tx, hops] of byTx) {
    if (hops.some((h) => h.anomalous)) {
      dropped.anomalous++;
      continue;
    }
    hops.sort((a, b) => a.index - b.index);
    const net = new Map<string, { amount: number; in: number; out: number; price: number }>();
    const add = (mint: string, amount: number, price: number) => {
      const n = net.get(mint) ?? { amount: 0, in: 0, out: 0, price };
      n.amount += amount;
      if (amount > 0) n.in += amount;
      else n.out -= amount;
      if (!n.price && price) n.price = price;
      net.set(mint, n);
    };
    for (const h of hops) {
      add(h.from, -h.fromAmount, h.fromUsd);
      add(h.to, h.toAmount, h.toUsd);
    }
    // A token the route both received and paid on is an intermediate hop; what is left of it is a pool fee or rounding.
    const legs = [...net.entries()].filter(([, n]) => Math.abs(n.amount) > Math.max(n.in, n.out) * (n.in > 0 && n.out > 0 ? 0.05 : 1e-9));
    const spent = legs.filter(([, n]) => n.amount < 0);
    const got = legs.filter(([, n]) => n.amount > 0);
    const usd = (l: typeof legs) => l.reduce((s, [, n]) => s + Math.abs(n.amount) * n.price, 0);
    const time = hops[0].time;
    const first = hops[0];
    const last = hops[hops.length - 1];
    if (legs.length && legs.every(([m]) => QUOTES.has(m))) dropped.quoteOnly++;
    else if (got.length === 1 && !QUOTES.has(got[0][0]) && spent.length >= 1 && spent.every(([m]) => QUOTES.has(m))) {
      swaps.push({ tx, time, token: got[0][0], side: "buy", amount: got[0][1].amount, usd: usd(spent), pool: last.pool, dex: last.dex });
    } else if (spent.length === 1 && !QUOTES.has(spent[0][0]) && got.length >= 1 && got.every(([m]) => QUOTES.has(m))) {
      swaps.push({ tx, time, token: spent[0][0], side: "sell", amount: -spent[0][1].amount, usd: usd(got), pool: first.pool, dex: first.dex });
    } else if (spent.length === 1 && got.length === 1 && !QUOTES.has(spent[0][0]) && !QUOTES.has(got[0][0])) {
      const value = usd(spent) || usd(got);
      swaps.push({ tx, time, token: spent[0][0], side: "sell", amount: -spent[0][1].amount, usd: value, pool: first.pool, dex: first.dex });
      swaps.push({ tx, time, token: got[0][0], side: "buy", amount: got[0][1].amount, usd: value, pool: last.pool, dex: last.dex });
    } else dropped.unclear++;
  }
  swaps.sort((a, b) => a.time - b.time || (a.side === "sell" ? -1 : 1));
  return { swaps, transactions: byTx.size, dropped };
}
