import type { DatabaseSync } from "node:sqlite";
import { CoinGecko, HttpError } from "./cg.ts";
import { fetchTrades, toSwaps, type Swap } from "./trades.ts";

// Turns a wallet's last 90 days of swaps into positions (average cost per token) and a few plain
// statements about what the wallet did. Every statement describes trades; none of them labels the person.

type Position = { token: string; opened: number; closed: number | null; cost: number; realized: number; buys: Swap[]; sells: Swap[] };
type Exit = { time: number; tx: string; closes: boolean; position: Position };
type Example = { tx: string; time: number; token: string; text: string };
export type Finding = { id: string; title: string; text: string; usd: number | null; examples: Example[] };
export type Report = Awaited<ReturnType<typeof analyzeWallet>>;

const DAYS = 90;
const QUICK = 600;
const AFTER_EXITS = 20;
const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
const usd = (x: number) => "$" + Math.round(Math.abs(x)).toLocaleString("en-US");
const madeLost = (x: number) => (x >= 0 ? "made " + usd(x) : "lost " + usd(x));
const pct = (k: number, n: number) => Math.round((100 * k) / n) + "%";
const times = (x: number) => x.toFixed(1) + " times";
const plural = (n: number, unit: string) => n + " " + unit + (n === 1 ? "" : "s");
const duration = (s: number) => {
  if (s < 90) return plural(Math.round(s), "second");
  if (s < 3600) return plural(Math.round(s / 60), "minute");
  if (s < 2 * 86400) return (s / 3600).toFixed(1) + " hours";
  return (s / 86400).toFixed(1) + " days";
};
const price = (x: number) => "$" + (x >= 1 ? x.toFixed(2) : x.toPrecision(3));
const signedPct = (x: number) => (x >= 0 ? "+" : "−") + Math.round(Math.abs(100 * x)) + "%";
const clientError = (e: unknown) => e instanceof HttpError && e.status >= 400 && e.status < 500 && e.status !== 429;

async function optional<T>(f: () => Promise<T>): Promise<T | null> {
  try {
    return await f();
  } catch (e) {
    if (clientError(e)) return null;
    throw e;
  }
}

function buildPositions(swaps: Swap[]) {
  const open = new Map<string, { qty: number; cost: number; peak: number; pos: Position }>();
  const positions: Position[] = [];
  const exits: Exit[] = [];
  const positionOf = new Map<Swap, Position>();
  let unknownSells = 0;
  for (const s of swaps) {
    let o = open.get(s.token);
    if (s.side === "buy") {
      if (!o) {
        const pos: Position = { token: s.token, opened: s.time, closed: null, cost: 0, realized: 0, buys: [], sells: [] };
        o = { qty: 0, cost: 0, peak: 0, pos };
        open.set(s.token, o);
        positions.push(pos);
      }
      o.qty += s.amount;
      o.cost += s.usd;
      o.peak = Math.max(o.peak, o.qty);
      o.pos.cost += s.usd;
      o.pos.buys.push(s);
      positionOf.set(s, o.pos);
      continue;
    }
    if (!o || o.qty <= 0 || s.amount <= 0) {
      unknownSells++;
      continue;
    }
    const sold = Math.min(s.amount, o.qty);
    const basis = o.cost * (sold / o.qty);
    o.qty -= sold;
    o.cost -= basis;
    o.pos.realized += s.usd * (sold / s.amount) - basis;
    o.pos.sells.push(s);
    const closes = o.qty <= o.peak * 0.01;
    exits.push({ time: s.time, tx: s.tx, closes, position: o.pos });
    if (closes) {
      o.pos.closed = s.time;
      open.delete(s.token);
    }
  }
  return { positions, exits, positionOf, unknownSells };
}

async function poolCreatedAt(db: DatabaseSync, cg: CoinGecko, pools: string[], now: number) {
  const out = new Map<string, number | null>();
  const get = db.prepare("SELECT created_at FROM pools WHERE address = ?");
  const put = db.prepare("INSERT OR REPLACE INTO pools (address, created_at, fetched_at) VALUES (?, ?, ?)");
  const missing: string[] = [];
  for (const p of pools) {
    const r = get.get(p) as { created_at: number | null } | undefined;
    if (r) out.set(p, r.created_at);
    else missing.push(p);
  }
  for (let i = 0; i < missing.length; i += 50) {
    const chunk = missing.slice(i, i + 50);
    const j = await optional(() => cg.get("/onchain/networks/solana/pools/multi/" + chunk.join(","), "pools_multi"));
    for (const d of j?.data ?? []) {
      const created = Math.floor(Date.parse(d.attributes?.pool_created_at) / 1000) || null;
      put.run(d.attributes.address, created, now);
      out.set(d.attributes.address, created);
    }
    for (const p of chunk) if (!out.has(p)) put.run(p, null, now), out.set(p, null);
  }
  return out;
}

export async function analyzeWallet(db: DatabaseSync, cg: CoinGecko, wallet: string, tz: string, now = Math.floor(Date.now() / 1000)) {
  const { rows, complete, from } = await fetchTrades(db, cg, wallet, DAYS, now);
  const { swaps, transactions, dropped } = toSwaps(rows);
  const { positions, exits, positionOf, unknownSells } = buildPositions(swaps);
  const buys = swaps.filter((s) => s.side === "buy");
  const closed = positions.filter((p) => p.closed !== null);
  const findings: Finding[] = [];
  const ex = (s: { tx: string; time: number; token: string }, text: string): Example => ({ tx: s.tx, time: s.time, token: s.token, text });

  // Buying again soon after closing a position at a loss, compared with after closing one at a gain.
  const closes = exits.filter((e) => e.closes);
  const quickBuyAfter = (e: Exit) => buys.find((b) => b.time >= e.time && b.time - e.time <= QUICK && b.tx !== e.tx);
  const losing = closes.filter((e) => e.position.realized < 0);
  const winning = closes.filter((e) => e.position.realized > 0);
  const afterLoss = losing.flatMap((e) => {
    const b = quickBuyAfter(e);
    return b ? [{ e, b }] : [];
  });
  const afterWin = winning.filter((e) => quickBuyAfter(e));
  if (losing.length >= 5 && afterLoss.length >= 2) {
    const into = [...new Set(afterLoss.map((x) => positionOf.get(x.b)!))];
    const result = sum(into.map((p) => p.realized));
    findings.push({
      id: "after-loss",
      title: "Buying again right after a loss",
      text:
        "After closing a position at a loss, you bought again within 10 minutes " + afterLoss.length + " of " + losing.length + " times (" + pct(afterLoss.length, losing.length) + "), a median " + duration(median(afterLoss.map((x) => x.b.time - x.e.time))) + " later." +
        (winning.length >= 5 ? " After closing one at a gain, you did so " + afterWin.length + " of " + winning.length + " times (" + pct(afterWin.length, winning.length) + ")." : "") +
        " Those quick buys were a median " + times(median(afterLoss.map((x) => x.b.usd / Math.max(1, x.e.position.cost)))) + " the size of the position you had just closed, and the positions they went into have " + madeLost(result) + " so far.",
      usd: result,
      examples: afterLoss
        .slice(-5)
        .reverse()
        .map((x) => ex(x.b, "Bought " + usd(x.b.usd) + " " + duration(x.b.time - x.e.time) + " after closing a " + usd(x.e.position.realized) + " loss")),
    });
  }

  // Buys between midnight and 6 a.m. in the person's own time zone.
  const hour = (t: number) => Number(new Intl.DateTimeFormat("en-GB", { hour: "numeric", hourCycle: "h23", timeZone: tz }).format(new Date(t * 1000)));
  const night = (p: Position) => hour(p.opened) < 6;
  const nightBuys = buys.filter((b) => hour(b.time) < 6);
  const nightClosed = closed.filter(night);
  const dayClosed = closed.filter((p) => !night(p));
  if (buys.length >= 20 && nightBuys.length >= 5 && nightClosed.length >= 3) {
    const n = sum(nightClosed.map((p) => p.realized));
    findings.push({
      id: "night",
      title: "Trading between midnight and 6 a.m.",
      text: nightBuys.length + " of your " + buys.length + " buys (" + pct(nightBuys.length, buys.length) + ") were between midnight and 6 a.m. (" + tz + "). The " + nightClosed.length + " positions you opened then and have since closed " + madeLost(n) + "; the " + dayClosed.length + " you opened during the rest of the day " + madeLost(sum(dayClosed.map((p) => p.realized))) + ".",
      usd: n,
      examples: nightClosed
        .sort((a, b) => a.realized - b.realized)
        .slice(0, 5)
        .map((p) => ex(p.buys[0], "Opened at " + String(hour(p.opened)).padStart(2, "0") + ":xx, closed with " + (p.realized >= 0 ? "a gain" : "a loss") + " of " + usd(p.realized))),
    });
  }

  // Buys into pools less than an hour old.
  const created = await poolCreatedAt(db, cg, [...new Set(buys.map((b) => b.pool))], now);
  const freshBuys = buys.filter((b) => {
    const c = created.get(b.pool);
    return c && b.time - c >= 0 && b.time - c < 3600;
  });
  const freshClosed = [...new Set(freshBuys.map((b) => positionOf.get(b)!))].filter((p) => p.closed !== null);
  if (freshBuys.length >= 5 && freshClosed.length >= 3) {
    const r = sum(freshClosed.map((p) => p.realized));
    findings.push({
      id: "fresh-pools",
      title: "Buying pools less than an hour old",
      text: freshBuys.length + " of your " + buys.length + " buys (" + pct(freshBuys.length, buys.length) + ") went into pools less than an hour old. The " + freshClosed.length + " of those positions you have closed " + madeLost(r) + " in total, and " + freshClosed.filter((p) => p.realized < -0.5 * p.cost).length + " of them lost more than half of what you put in.",
      usd: r,
      examples: freshBuys
        .slice(-5)
        .reverse()
        .map((b) => ex(b, "Bought " + usd(b.usd) + " " + duration(b.time - (created.get(b.pool) ?? b.time)) + " after the pool opened")),
    });
  }

  // How long losing and winning positions were held.
  const held = (ps: Position[]) => median(ps.map((p) => p.closed! - p.opened));
  const losers = closed.filter((p) => p.realized < 0);
  const winners = closed.filter((p) => p.realized > 0);
  if (losers.length >= 5 && winners.length >= 5) {
    findings.push({
      id: "holding",
      title: "How long you held",
      text: "You held positions that ended in a loss for a median " + duration(held(losers)) + ", and positions that ended in a gain for a median " + duration(held(winners)) + ". " + winners.length + " of your " + closed.length + " closed positions (" + pct(winners.length, closed.length) + ") ended in a gain.",
      usd: null,
      examples: [],
    });
  }

  // Buy size after two or more losing closes in a row.
  const usual = median(buys.map((b) => b.usd));
  const afterStreak: Swap[] = [];
  let streak = 0;
  const events = [...closes.map((e) => ({ t: e.time, e, b: null as Swap | null })), ...buys.map((b) => ({ t: b.time, e: null as Exit | null, b }))].sort((a, b) => a.t - b.t);
  for (const ev of events) {
    if (ev.e) streak = ev.e.position.realized < 0 ? streak + 1 : 0;
    else if (ev.b && streak >= 2) {
      afterStreak.push(ev.b);
      streak = 0;
    }
  }
  if (afterStreak.length >= 4 && usual > 0) {
    const m = median(afterStreak.map((b) => b.usd));
    findings.push({
      id: "after-streak",
      title: "Buy size after a losing streak",
      text: "After two or more losing positions in a row, your next buy was a median " + usd(m) + ", " + times(m / usual) + " your usual buy of " + usd(usual) + ". This happened " + afterStreak.length + " times.",
      usd: null,
      examples: afterStreak
        .slice(-5)
        .reverse()
        .map((b) => ex(b, "Bought " + usd(b.usd) + " after a losing streak")),
    });
  }

  // What the price did in the day after the largest positions were sold.
  const settled = closed
    .filter((p) => p.closed! <= now - 86400 - 3600)
    .sort((a, b) => b.cost - a.cost)
    .slice(0, AFTER_EXITS);
  const later: { p: Position; s: Swap; sold: number; dayAfter: number }[] = [];
  for (const p of settled) {
    const s = p.sells[p.sells.length - 1];
    const t = s.time + 86400;
    const j = await optional(() =>
      cg.get("/onchain/networks/solana/tokens/" + p.token + "/ohlcv/hour?aggregate=1&limit=2&currency=usd&include_empty_intervals=true&include_inactive_source=true&before_timestamp=" + (t + 3600), "token_ohlcv"),
    );
    const candle = (j?.data?.attributes?.ohlcv_list ?? []).find((c: number[]) => c[0] <= t && t < c[0] + 3600);
    if (candle && s.amount > 0 && s.usd > 0) later.push({ p, s, sold: s.usd / s.amount, dayAfter: Number(candle[4]) });
  }
  if (later.length >= 5) {
    const change = (x: (typeof later)[number]) => x.dayAfter / x.sold - 1;
    const up = later.filter((x) => change(x) > 0.05);
    const down = later.filter((x) => change(x) < -0.05);
    findings.push({
      id: "after-exit",
      title: "What the price did after you sold",
      text:
        "A day after you sold your " + later.length + " largest positions, " + down.length + " of those tokens were more than 5% below your sell price and " + up.length + " were more than 5% above it." +
        (up.length >= 2 ? " The ones above had risen a median " + Math.round(100 * median(up.map(change))) + "%." : "") +
        (down.length >= 2 ? " The ones below had fallen a median " + Math.round(-100 * median(down.map(change))) + "%." : ""),
      usd: null,
      examples: [...later]
        .sort((a, b) => Math.abs(change(b)) - Math.abs(change(a)))
        .slice(0, 5)
        .map((x) => ex(x.s, "Sold at " + price(x.sold) + "; a day later it was " + price(x.dayAfter) + " (" + signedPct(change(x)) + ")")),
    });
  }

  const pnl = await optional(() => cg.get("/onchain/wallets/" + wallet + "/pnl?networks=solana&per_page=1", "wallet_pnl"));
  const bal = await optional(() => cg.get("/onchain/wallets/" + wallet + "/balances?networks=solana&per_page=5&sort=value_usd_desc", "wallet_balances"));
  const byCost = [...closed].sort((a, b) => a.realized - b.realized);
  const summarize = (p: Position) => ({ token: p.token, opened: p.opened, closed: p.closed, cost: p.cost, realized: p.realized });
  const worst = byCost.slice(0, 5).filter((p) => p.realized < 0).map(summarize);
  const best = byCost.slice(-5).reverse().filter((p) => p.realized > 0).map(summarize);
  const wanted = [...new Set([...findings.flatMap((f) => f.examples.map((e) => e.token)), ...worst.map((p) => p.token), ...best.map((p) => p.token)])].slice(0, 50);
  const symbols: Record<string, string> = {};
  if (wanted.length) {
    const j = await optional(() => cg.get("/onchain/networks/solana/tokens/multi/" + wanted.join(","), "tokens_multi"));
    for (const d of j?.data ?? []) symbols[d.attributes.address] = d.attributes.symbol;
  }
  const first = findings.filter((f) => f.id === "after-loss");
  const rest = findings.filter((f) => f.id !== "after-loss").sort((a, b) => Math.abs(b.usd ?? 0) - Math.abs(a.usd ?? 0));
  const pa = pnl?.data?.attributes;
  const ba = bal?.data?.attributes;
  return {
    wallet,
    tz,
    made_at: now,
    window: { from, to: now, complete },
    counts: {
      rows: rows.length,
      transactions,
      dropped,
      swaps: swaps.length,
      buys: buys.length,
      sells: swaps.length - buys.length,
      tokens: new Set(swaps.map((s) => s.token)).size,
      closed_positions: closed.length,
      sells_with_unknown_cost: unknownSells,
    },
    realized_usd: sum(positions.map((p) => p.realized)),
    bought_usd: sum(buys.map((b) => b.usd)),
    all_time: pa ? { realized_usd: Number(pa.total_realized_pnl_usd), unrealized_usd: Number(pa.total_unrealized_pnl_usd), tokens: Number(pa.total_tokens) } : null,
    holdings: ba ? { value_usd: Number(ba.total_value_usd), tokens: Number(ba.total_holdings), top: (ba.balances ?? []).map((b: any) => ({ symbol: b.symbol, value_usd: b.value_usd === null ? null : Number(b.value_usd) })) } : null,
    findings: [...first, ...rest],
    positions: { worst, best },
    symbols,
  };
}

export async function getReport(db: DatabaseSync, cg: CoinGecko, wallet: string, tz: string, maxAgeSec = 3600) {
  const now = Math.floor(Date.now() / 1000);
  const row = db.prepare("SELECT made_at, report FROM reports WHERE wallet = ? AND tz = ?").get(wallet, tz) as { made_at: number; report: string } | undefined;
  if (row && now - row.made_at < maxAgeSec) return JSON.parse(row.report) as Report;
  const report = await analyzeWallet(db, cg, wallet, tz, now);
  db.prepare("INSERT OR REPLACE INTO reports (wallet, tz, made_at, report) VALUES (?, ?, ?, ?)").run(wallet, tz, now, JSON.stringify(report));
  return report;
}
