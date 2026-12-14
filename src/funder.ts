import type { DatabaseSync } from "node:sqlite";
import { PublicKey } from "@solana/web3.js";

// Gives a browser-made demo wallet a little devnet SOL, once per address, a few times per visitor a day and a few
// times an hour in all. The checks and the reservation of a grant happen with no await in between, so a burst of
// requests cannot pass the checks before the first one is recorded; a row with no signature is a grant in flight and
// counts against every limit. Transfers go out one at a time.

export type Chain = {
  balance(): Promise<number>;
  send(to: PublicKey, lamports: number): Promise<string>;
};
export type Limits = { grant: number; perIpPerDay: number; perHour: number };

export function makeFunder(chain: Chain, limits: Limits) {
  let sending: Promise<unknown> = Promise.resolve();
  return async function fundDemoWallet(db: DatabaseSync, address: string, ip: string) {
    const to = new PublicKey(address);
    const now = Math.floor(Date.now() / 1000);
    const done = db.prepare("SELECT sig, lamports, at FROM faucet WHERE pubkey = ?").get(address) as { sig: string | null; lamports: number; at: number } | undefined;
    if (done?.sig) return { status: "already", sig: done.sig, lamports: done.lamports };
    if (done && now - done.at < 120) return { status: "pending" };
    const { n } = db.prepare("SELECT COUNT(*) AS n FROM faucet WHERE ip = ? AND at > ?").get(ip, now - 86400) as { n: number };
    if (n >= limits.perIpPerDay) return { status: "limit" };
    const { h } = db.prepare("SELECT COUNT(*) AS h FROM faucet WHERE at > ?").get(now - 3600) as { h: number };
    if (h >= limits.perHour) return { status: "busy" };
    db.prepare("INSERT OR REPLACE INTO faucet (pubkey, ip, lamports, sig, at) VALUES (?, ?, ?, NULL, ?)").run(address, ip, limits.grant, now);
    const grant = sending.then(async () => {
      if ((await chain.balance()) < limits.grant + 10_000) return { status: "empty" };
      const sig = await chain.send(to, limits.grant);
      db.prepare("UPDATE faucet SET sig = ? WHERE pubkey = ?").run(sig, address);
      return { status: "sent", sig, lamports: limits.grant };
    });
    sending = grant.catch(() => {});
    try {
      const result = await grant;
      if (result.status === "empty") db.prepare("DELETE FROM faucet WHERE pubkey = ? AND sig IS NULL").run(address);
      return result;
    } catch (e) {
      db.prepare("DELETE FROM faucet WHERE pubkey = ? AND sig IS NULL").run(address);
      throw e;
    }
  };
}
