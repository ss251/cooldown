import { readFileSync } from "node:fs";
import { Connection, Keypair, LAMPORTS_PER_SOL, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { root } from "./db.ts";
import { makeFunder } from "./funder.ts";
import { setting } from "./setting.ts";

export const RPC = process.env.COOLDOWN_RPC ?? "https://api.devnet.solana.com";
const conn = new Connection(RPC, "confirmed");
const faucetKey = process.env.COOLDOWN_FAUCET_KEY ?? readFileSync(process.env.COOLDOWN_FAUCET ?? root + "keys/faucet.json", "utf8");
const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(faucetKey)));

export const fundDemoWallet = makeFunder(
  {
    balance: () => conn.getBalance(faucet.publicKey),
    send: (to, lamports) => sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: to, lamports })), [faucet], { commitment: "confirmed" }),
  },
  { grant: Math.round(setting("COOLDOWN_DEMO_SOL", 0.05) * LAMPORTS_PER_SOL), perIpPerDay: setting("COOLDOWN_DEMO_PER_IP", 3), perHour: setting("COOLDOWN_DEMO_PER_HOUR", 12) },
);
