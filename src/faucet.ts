import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { root } from "./db.ts";

// Gives a browser-made demo wallet a little devnet SOL, once per address and a few times per visitor a day.

export const RPC = process.env.COOLDOWN_RPC ?? "https://api.devnet.solana.com";
const GRANT = Math.round(Number(process.env.COOLDOWN_DEMO_SOL ?? 0.05) * LAMPORTS_PER_SOL);
const PER_IP_PER_DAY = Number(process.env.COOLDOWN_DEMO_PER_IP ?? 3);
const conn = new Connection(RPC, "confirmed");
const faucetKey = process.env.COOLDOWN_FAUCET_KEY ?? readFileSync(process.env.COOLDOWN_FAUCET ?? root + "keys/faucet.json", "utf8");
const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(faucetKey)));

export async function fundDemoWallet(db: DatabaseSync, address: string, ip: string) {
  const to = new PublicKey(address);
  const now = Math.floor(Date.now() / 1000);
  const done = db.prepare("SELECT sig, lamports FROM faucet WHERE pubkey = ?").get(address) as { sig: string | null; lamports: number } | undefined;
  if (done?.sig) return { status: "already", sig: done.sig, lamports: done.lamports };
  const { n } = db.prepare("SELECT COUNT(*) AS n FROM faucet WHERE ip = ? AND at > ?").get(ip, now - 86400) as { n: number };
  if (n >= PER_IP_PER_DAY) return { status: "limit" };
  if ((await conn.getBalance(faucet.publicKey)) < GRANT + 10_000) return { status: "empty" };
  db.prepare("INSERT OR REPLACE INTO faucet (pubkey, ip, lamports, sig, at) VALUES (?, ?, ?, NULL, ?)").run(address, ip, GRANT, now);
  try {
    const tx = new Transaction().add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: to, lamports: GRANT }));
    const sig = await sendAndConfirmTransaction(conn, tx, [faucet], { commitment: "confirmed" });
    db.prepare("UPDATE faucet SET sig = ? WHERE pubkey = ?").run(sig, address);
    return { status: "sent", sig, lamports: GRANT };
  } catch (e) {
    db.prepare("DELETE FROM faucet WHERE pubkey = ? AND sig IS NULL").run(address);
    throw e;
  }
}
