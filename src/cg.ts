import type { DatabaseSync, StatementSync } from "node:sqlite";

const BASE = process.env.COOLDOWN_CG_BASE ?? "https://pro-api.coingecko.com/api/v3";
const MIN_GAP_MS = 150;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export class CoinGecko {
  key: string;
  logCall: StatementSync;
  countDay: StatementSync;
  lastCallAt = 0;

  constructor(db: DatabaseSync) {
    const key = process.env.COINGECKO_API_KEY;
    if (!key) throw new Error("COINGECKO_API_KEY is not set");
    this.key = key;
    this.logCall = db.prepare(
      "INSERT INTO api_calls (ts, day, endpoint, path, status, ms, attempt, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    );
    this.countDay = db.prepare("SELECT COUNT(*) AS n FROM api_calls WHERE day = ?");
  }

  callsToday(): number {
    const row = this.countDay.get(new Date().toISOString().slice(0, 10)) as { n: number };
    return row.n;
  }

  async get(path: string, endpoint: string, maxAttempts = 6): Promise<any> {
    for (let attempt = 1; ; attempt++) {
      const slot = Math.max(Date.now(), this.lastCallAt + MIN_GAP_MS);
      this.lastCallAt = slot;
      if (slot > Date.now()) await sleep(slot - Date.now());
      const started = Date.now();
      let status = 0;
      let text = "";
      let retryAfter = 0;
      let error: string | null = null;
      try {
        const res = await fetch(BASE + path, {
          headers: { "x-cg-pro-api-key": this.key, accept: "application/json" },
          signal: AbortSignal.timeout(30_000),
        });
        status = res.status;
        retryAfter = Number(res.headers.get("retry-after")) || 0;
        text = await res.text();
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const ms = Date.now() - started;
      if (status !== 200 && !error) error = text.slice(0, 200);
      this.logCall.run(Math.floor(started / 1000), new Date(started).toISOString().slice(0, 10), endpoint, path.slice(0, 500), status, ms, attempt, error);
      if (status === 200) return JSON.parse(text);
      const retryable = status === 0 || status === 429 || status >= 500;
      if (!retryable) throw new HttpError(status, `${endpoint} ${status}: ${error}`);
      if (attempt >= maxAttempts) throw new HttpError(status, `${endpoint} gave up after ${attempt} attempts: ${status} ${error}`);
      const backoff = retryAfter > 0 ? retryAfter * 1000 : Math.min(120_000, 5_000 * 2 ** (attempt - 1));
      console.log(JSON.stringify({ t: new Date().toISOString(), msg: "backoff", endpoint, status, attempt, waitMs: backoff }));
      await sleep(backoff + Math.floor(Math.random() * 2000));
    }
  }
}
