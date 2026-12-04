import { readFileSync } from "node:fs";
import { BN, BorshCoder } from "@anchor-lang/core";
import type { Idl } from "@anchor-lang/core";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";

// End-to-end withdraw check on devnet against the deployed program. A fresh owner wallet, funded from the faucet key,
// locks a little SOL for a short time, tries to withdraw at once (sent without preflight, so the refusal lands on
// chain), waits for the chain clock to reach the unlock time, withdraws, and returns what is left to the faucet.
// Every transaction's block time is compared with the unlock time.
// Run from program/: node scripts/devnet-withdraw.ts [seconds, default 40]

const RPC = process.env.COOLDOWN_RPC ?? "https://api.devnet.solana.com";
const idl = JSON.parse(readFileSync("target/idl/cooldown.json", "utf8")) as Idl;
const coder = new BorshCoder(idl);
const PROGRAM = new PublicKey(idl.address);
const conn = new Connection(RPC, "confirmed");
const faucet = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.COOLDOWN_FAUCET ?? "../keys/faucet.json", "utf8"))));
const owner = Keypair.generate();
const seconds = Number(process.argv[2] ?? 40);
const vaultId = Date.now();
const amount = LAMPORTS_PER_SOL / 100;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const solscan = (sig: string) => "https://solscan.io/tx/" + sig + "?cluster=devnet";
const chainNow = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY))!.data.readBigInt64LE(32));
const id8 = Buffer.alloc(8);
id8.writeBigUInt64LE(BigInt(vaultId));
const vault = PublicKey.findProgramAddressSync([Buffer.from("vault"), owner.publicKey.toBuffer(), id8], PROGRAM)[0];
const withdrawIx = () => new TransactionInstruction({ programId: PROGRAM, keys: [{ pubkey: owner.publicKey, isSigner: true, isWritable: true }, { pubkey: vault, isSigner: false, isWritable: true }], data: coder.instruction.encode("withdraw_sol", {}) });

async function landed(sig: string) {
  for (let i = 0; i < 30; i++) {
    const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
    if (tx) return { sig, slot: tx.slot, blockTime: tx.blockTime ?? null, err: tx.meta?.err ?? null, error: (tx.meta?.logMessages ?? []).join("\n").match(/Error Code: (\w+)\. Error Number: \d+\. Error Message: ([^\n]*)/)?.slice(1, 3) ?? null };
    await sleep(1000);
  }
  throw new Error("transaction " + sig + " not found");
}

async function sendRaw(ix: TransactionInstruction) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  const tx = new Transaction({ feePayer: owner.publicKey, blockhash, lastValidBlockHeight }).add(ix);
  tx.sign(owner);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  return landed(sig);
}

const out: Record<string, unknown> = { program: PROGRAM.toBase58(), owner: owner.publicKey.toBase58(), vault: vault.toBase58() };
try {
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: faucet.publicKey, toPubkey: owner.publicKey, lamports: amount * 2 })), [faucet], { commitment: "confirmed" });
  const unlockAt = (await chainNow()) + seconds;
  out.unlock_at = unlockAt;
  const lock = new TransactionInstruction({
    programId: PROGRAM,
    keys: [{ pubkey: owner.publicKey, isSigner: true, isWritable: true }, { pubkey: vault, isSigner: false, isWritable: true }, { pubkey: SystemProgram.programId, isSigner: false, isWritable: false }],
    data: coder.instruction.encode("lock_sol", { vault_id: new BN(vaultId), amount: new BN(amount), unlock_at: new BN(unlockAt), cosigner: null }),
  });
  const locked = await sendRaw(lock);
  if (locked.err) throw new Error("lock failed: " + JSON.stringify(locked));
  out.lock = { ...locked, solscan: solscan(locked.sig) };

  const early = await sendRaw(withdrawIx());
  out.early_withdraw = { ...early, solscan: solscan(early.sig), seconds_before_unlock: early.blockTime === null ? null : unlockAt - early.blockTime };
  if (!early.err || early.error?.[0] !== "StillLocked") throw new Error("the early withdrawal was not refused with StillLocked: " + JSON.stringify(early));
  if (early.blockTime !== null && early.blockTime >= unlockAt) throw new Error("the early withdrawal landed after the unlock time; use more seconds");
  if (!(await conn.getAccountInfo(vault))) throw new Error("the vault disappeared after a refused withdrawal");

  while ((await chainNow()) < unlockAt) await sleep(2000);
  const before = await conn.getBalance(owner.publicKey);
  const onTime = await sendRaw(withdrawIx());
  if (onTime.err) throw new Error("the on-time withdrawal failed: " + JSON.stringify(onTime));
  if (onTime.blockTime !== null && onTime.blockTime < unlockAt) throw new Error("a withdrawal succeeded before the unlock time");
  if (await conn.getAccountInfo(vault)) throw new Error("the vault is still open after the withdrawal");
  const after = await conn.getBalance(owner.publicKey);
  out.on_time_withdraw = { ...onTime, solscan: solscan(onTime.sig), seconds_after_unlock: onTime.blockTime === null ? null : onTime.blockTime - unlockAt, owner_gained_lamports: after - before };
  if (after - before < amount) throw new Error("the owner got back less than the amount locked");
  out.result = "pass";
} catch (e) {
  out.result = "fail";
  out.error = String(e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  const left = await conn.getBalance(owner.publicKey);
  if (left > 5000) await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: owner.publicKey, toPubkey: faucet.publicKey, lamports: left - 5000 })), [owner], { commitment: "confirmed" });
  console.log(JSON.stringify(out, null, 2));
}
