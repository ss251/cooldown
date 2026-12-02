import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("..", import.meta.url));

export function openDb(path = process.env.COOLDOWN_DB ?? `${root}data/cooldown.db`): DatabaseSync {
  mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 10000;

    CREATE TABLE IF NOT EXISTS api_calls (
      id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, day TEXT NOT NULL, endpoint TEXT NOT NULL, path TEXT NOT NULL,
      status INTEGER NOT NULL, ms INTEGER NOT NULL, attempt INTEGER NOT NULL, error TEXT
    );
    CREATE INDEX IF NOT EXISTS api_calls_day ON api_calls(day);
    DROP TABLE IF EXISTS trade_pages;
    CREATE TABLE IF NOT EXISTS trade_windows (
      wallet TEXT NOT NULL, window_from INTEGER NOT NULL, window_to INTEGER NOT NULL, fetched_at INTEGER NOT NULL,
      complete INTEGER NOT NULL, rows TEXT NOT NULL, PRIMARY KEY (wallet, window_from)
    );
    CREATE TABLE IF NOT EXISTS pools (address TEXT PRIMARY KEY, created_at INTEGER, fetched_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS reports (
      wallet TEXT NOT NULL, tz TEXT NOT NULL, made_at INTEGER NOT NULL, report TEXT NOT NULL, PRIMARY KEY (wallet, tz)
    );
    CREATE TABLE IF NOT EXISTS faucet (
      pubkey TEXT PRIMARY KEY, ip TEXT NOT NULL, lamports INTEGER NOT NULL, sig TEXT, at INTEGER NOT NULL
    );
  `);
  return db;
}
