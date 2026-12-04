import { BN, BorshCoder } from "@anchor-lang/core";
import type { Idl } from "@anchor-lang/core";
import { assert } from "chai";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import { AccountLayout, createInitializeAccount3Instruction, createInitializeMint2Instruction, createMintToInstruction, MINT_SIZE, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { address, getTransactionDecoder, lamports } from "@solana/kit";
import litesvm from "litesvm";

// Clock tests: LiteSVM runs the built program in-process and lets each test set the chain's clock to the exact second,
// so the unlock boundary is checked at unlock_at - 1 and unlock_at rather than by waiting on a validator.

const { Clock, FailedTransactionMetadata, LiteSVM } = litesvm;
const idl = JSON.parse(readFileSync("target/idl/cooldown.json", "utf8")) as Idl;
const coder = new BorshCoder(idl);
const PROGRAM = new PublicKey(idl.address);
const MAX_LOCK_SECS = 366 * 24 * 3600;
const START = 1_796_000_000n;
const SOL = 1_000_000_000;

const id8 = (id: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(id));
  return b;
};
const vaultOf = (owner: PublicKey, id: number) => PublicKey.findProgramAddressSync([Buffer.from("vault"), owner.toBuffer(), id8(id)], PROGRAM)[0];
const tokensOf = (vault: PublicKey) => PublicKey.findProgramAddressSync([Buffer.from("tokens"), vault.toBuffer()], PROGRAM)[0];
const meta = (pubkey: PublicKey, isWritable: boolean, isSigner = false) => ({ pubkey, isWritable, isSigner });
const ix = (name: string, keys: ReturnType<typeof meta>[], args: Record<string, bigint | number | PublicKey | null> = {}) =>
  new TransactionInstruction({
    programId: PROGRAM,
    keys,
    data: coder.instruction.encode(name, Object.fromEntries(Object.entries(args).map(([k, v]) => [k, typeof v === "bigint" || typeof v === "number" ? new BN(v.toString()) : v]))),
  });

class Chain {
  svm = new LiteSVM();
  constructor() {
    this.svm.addProgramFromFile(address(PROGRAM.toBase58()), "target/deploy/cooldown.so");
    this.at(START);
  }
  now = () => this.svm.getClock().unixTimestamp;
  at(t: bigint) {
    const c = this.svm.getClock();
    this.svm.setClock(new Clock(c.slot + 1n, c.epochStartTimestamp, c.epoch, c.leaderScheduleEpoch, t));
  }
  wallet() {
    const k = Keypair.generate();
    this.svm.airdrop(address(k.publicKey.toBase58()), lamports(10n * BigInt(SOL)));
    return k;
  }
  balance = (k: PublicKey) => Number(this.svm.getBalance(address(k.toBase58())) ?? 0n);
  exists = (k: PublicKey) => this.svm.getAccount(address(k.toBase58())).exists;
  tokenAmount = (k: PublicKey) => {
    const a = this.svm.getAccount(address(k.toBase58()));
    return a.exists ? AccountLayout.decode(Buffer.from(a.data)).amount : null;
  };
  vault(k: PublicKey) {
    const a = this.svm.getAccount(address(k.toBase58()));
    return a.exists ? (coder.accounts.decode("Vault", Buffer.from(a.data)) as { unlock_at: { toNumber(): number }; released_early: boolean }) : null;
  }
  // Sends one transaction; returns null on success, otherwise the program's error name (or the runtime error).
  send(signers: Keypair[], ...instructions: TransactionInstruction[]): string | null {
    this.svm.expireBlockhash();
    const tx = new Transaction({ feePayer: signers[0].publicKey, recentBlockhash: this.svm.latestBlockhash() }).add(...instructions);
    tx.sign(...signers);
    const r = this.svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
    if (!(r instanceof FailedTransactionMetadata)) return null;
    const logs = r.meta().logs().join("\n");
    return logs.match(/Error Code: (\w+)/)?.[1] ?? String(r.err());
  }
  lockSol(owner: Keypair, id: number, amount: number, unlockAt: bigint, cosigner: PublicKey | null = null) {
    return this.send([owner], ix("lock_sol", [meta(owner.publicKey, true, true), meta(vaultOf(owner.publicKey, id), true), meta(SystemProgram.programId, false)], { vault_id: id, amount, unlock_at: unlockAt, cosigner }));
  }
  withdrawSol = (owner: Keypair, vault: PublicKey) => this.send([owner], ix("withdraw_sol", [meta(owner.publicKey, true, true), meta(vault, true)]));
  extend = (owner: Keypair, vault: PublicKey, unlockAt: bigint) => this.send([owner], ix("extend", [meta(owner.publicKey, false, true), meta(vault, true)], { unlock_at: unlockAt }));
  release = (friend: Keypair, vault: PublicKey) => this.send([friend], ix("release_early", [meta(friend.publicKey, false, true), meta(vault, true)]));
}

describe("cooldown clock (LiteSVM)", () => {
  it("opens a SOL vault at its unlock time and not one second before", () => {
    const c = new Chain();
    const owner = c.wallet();
    const vault = vaultOf(owner.publicKey, 1);
    const T = START + 3600n;
    assert.isNull(c.lockSol(owner, 1, SOL / 2, T));
    const held = c.balance(vault);
    for (const t of [START, START + 1n, T - 60n, T - 1n]) {
      c.at(t);
      assert.equal(c.withdrawSol(owner, vault), "StillLocked", "withdraw at unlock_at - " + (T - t));
      assert.equal(c.balance(vault), held);
    }
    c.at(T);
    const before = c.balance(owner.publicKey);
    assert.isNull(c.withdrawSol(owner, vault));
    assert.isFalse(c.exists(vault));
    assert.equal(c.balance(owner.publicKey), before + held - 5000, "the owner gets the amount and the rent back, less the fee");
  });

  it("opens a token vault at its unlock time and not one second before, and returns every token", () => {
    const c = new Chain();
    const owner = c.wallet();
    const mint = Keypair.generate();
    const ownerTokens = Keypair.generate();
    const rent = 10_000_000;
    assert.isNull(
      c.send(
        [owner, mint, ownerTokens],
        SystemProgram.createAccount({ fromPubkey: owner.publicKey, newAccountPubkey: mint.publicKey, lamports: rent, space: MINT_SIZE, programId: TOKEN_PROGRAM_ID }),
        createInitializeMint2Instruction(mint.publicKey, 6, owner.publicKey, null),
        SystemProgram.createAccount({ fromPubkey: owner.publicKey, newAccountPubkey: ownerTokens.publicKey, lamports: rent, space: AccountLayout.span, programId: TOKEN_PROGRAM_ID }),
        createInitializeAccount3Instruction(ownerTokens.publicKey, mint.publicKey, owner.publicKey),
        createMintToInstruction(mint.publicKey, ownerTokens.publicKey, owner.publicKey, 1_000_000n),
      ),
    );
    const vault = vaultOf(owner.publicKey, 2);
    const vaultTokens = tokensOf(vault);
    const T = START + 86_400n;
    const lock = ix(
      "lock_token",
      [meta(owner.publicKey, true, true), meta(vault, true), meta(mint.publicKey, false), meta(ownerTokens.publicKey, true), meta(vaultTokens, true), meta(TOKEN_PROGRAM_ID, false), meta(SystemProgram.programId, false)],
      { vault_id: 2, amount: 400_000, unlock_at: T, cosigner: null },
    );
    assert.isNull(c.send([owner], lock));
    assert.equal(c.tokenAmount(vaultTokens), 400_000n);
    const withdraw = ix("withdraw_token", [meta(owner.publicKey, true, true), meta(vault, true), meta(mint.publicKey, false), meta(vaultTokens, true), meta(ownerTokens.publicKey, true), meta(TOKEN_PROGRAM_ID, false)]);
    c.at(T - 1n);
    assert.equal(c.send([owner], withdraw), "StillLocked");
    assert.equal(c.tokenAmount(vaultTokens), 400_000n);
    c.at(T);
    assert.isNull(c.send([owner], withdraw));
    assert.equal(c.tokenAmount(ownerTokens.publicKey), 1_000_000n);
    assert.isFalse(c.exists(vaultTokens));
    assert.isFalse(c.exists(vault));
  });

  it("moves the opening time with an extension, and never earlier", () => {
    const c = new Chain();
    const owner = c.wallet();
    const vault = vaultOf(owner.publicKey, 3);
    const T = START + 600n;
    assert.isNull(c.lockSol(owner, 3, SOL / 10, T));
    c.at(T - 10n);
    assert.equal(c.extend(owner, vault, T - 1n), "CanOnlyExtend");
    assert.equal(c.extend(owner, vault, T), "CanOnlyExtend");
    assert.isNull(c.extend(owner, vault, T + 60n));
    c.at(T);
    assert.equal(c.withdrawSol(owner, vault), "StillLocked", "the old unlock time no longer opens it");
    c.at(T + 59n);
    assert.equal(c.withdrawSol(owner, vault), "StillLocked");
    c.at(T + 60n);
    assert.isNull(c.withdrawSol(owner, vault));
  });

  it("opens early only after the named friend releases it, and an extension locks it again", () => {
    const c = new Chain();
    const owner = c.wallet();
    const friend = c.wallet();
    const stranger = c.wallet();
    const vault = vaultOf(owner.publicKey, 4);
    const T = START + 8n * 3600n;
    assert.isNull(c.lockSol(owner, 4, SOL / 10, T, friend.publicKey));
    c.at(START + 60n);
    assert.equal(c.release(stranger, vault), "NotCosigner");
    assert.equal(c.withdrawSol(owner, vault), "StillLocked");
    assert.isNull(c.release(friend, vault));
    assert.isNull(c.extend(owner, vault, T + 1n));
    assert.equal(c.withdrawSol(owner, vault), "StillLocked", "extending clears the release");
    assert.isNull(c.release(friend, vault));
    const strangerBefore = c.balance(stranger.publicKey);
    assert.isNotNull(c.withdrawSol(stranger, vault));
    assert.isAtMost(c.balance(stranger.publicKey), strangerBefore);
    assert.isNull(c.withdrawSol(owner, vault));
  });

  it("accepts a lock of exactly 366 days and refuses one a second longer", () => {
    const c = new Chain();
    const owner = c.wallet();
    assert.equal(c.lockSol(owner, 5, 1000, START + BigInt(MAX_LOCK_SECS) + 1n), "TooLong");
    assert.equal(c.lockSol(owner, 5, 1000, START), "UnlockInPast");
    assert.isNull(c.lockSol(owner, 5, 1000, START + BigInt(MAX_LOCK_SECS)));
    const vault = vaultOf(owner.publicKey, 5);
    c.at(START + 100n);
    assert.equal(c.extend(owner, vault, START + 100n + BigInt(MAX_LOCK_SECS) + 1n), "TooLong");
    assert.isNull(c.extend(owner, vault, START + 100n + BigInt(MAX_LOCK_SECS)));
  });

  // Seeded model check across time: random locks, releases, extensions, withdrawal attempts and clock jumps
  // (a jump lands on a vault's unlock time or the second before it, and its owner tries to withdraw). A withdrawal must succeed exactly when the clock has reached the
  // unlock time or the friend has released the vault, and only for the owner. Replay with COOLDOWN_SEED=<seed>.
  it("opens every vault exactly when the rules say, across a random run of 400 actions", () => {
    const seed = Number(process.env.COOLDOWN_SEED ?? Date.now() % 2 ** 31);
    console.log("      clock property seed", seed);
    let state = seed;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let x = Math.imul(state ^ (state >>> 15), 1 | state);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
    const c = new Chain();
    const people = [c.wallet(), c.wallet(), c.wallet()];
    type Model = { id: number; key: PublicKey; owner: Keypair; friend: Keypair | null; unlockAt: bigint; released: boolean; open: boolean; held: number };
    const vaults: Model[] = [];
    const counts: Record<string, number> = {};
    for (let step = 0, id = 100; step < 400; step++) {
      const live = vaults.filter((v) => v.open);
      const op = live.length < 2 || rand() < 0.15 ? "lock" : pick(["withdraw", "withdraw", "withdraw", "extend", "release", "tick", "jump"]);
      const where = "seed " + seed + " step " + step + " " + op;
      const now = c.now();
      if (op === "lock") {
        const owner = pick(people);
        const friend = rand() < 0.5 ? pick(people.filter((p) => p !== owner)) : null;
        const v: Model = { id: ++id, key: vaultOf(owner.publicKey, id), owner, friend, unlockAt: now + 1n + BigInt(Math.floor(rand() * 600)), released: false, open: true, held: 0 };
        assert.isNull(c.lockSol(owner, v.id, 1_000 + Math.floor(rand() * 1_000_000), v.unlockAt, friend?.publicKey ?? null), where);
        v.held = c.balance(v.key);
        vaults.push(v);
      } else if (op === "tick") {
        c.at(now + BigInt(1 + Math.floor(rand() * 30)));
      } else {
        const v = pick(live);
        if (op === "jump" && v.unlockAt > now) c.at(v.unlockAt - BigInt(Math.floor(rand() * 2)));
        const who = op === "jump" ? v.owner : pick(people);
        if (op === "withdraw" || op === "jump") {
          const now = c.now();
          const before = c.balance(v.owner.publicKey);
          const err = c.withdrawSol(who, v.key);
          const opens = who === v.owner && (now >= v.unlockAt || v.released);
          if (opens) {
            assert.isNull(err, where);
            assert.equal(c.balance(v.owner.publicKey), before + v.held - 5000, where);
            v.open = false;
          } else {
            assert.isNotNull(err, where);
            if (who === v.owner) assert.equal(err, "StillLocked", where);
            assert.equal(c.balance(v.key), v.held, where);
          }
        } else if (op === "extend") {
          const to = v.unlockAt + BigInt(Math.floor(rand() * 120) - 20);
          const err = c.extend(who, v.key, to);
          if (who === v.owner && to > v.unlockAt && to > now) {
            assert.isNull(err, where);
            Object.assign(v, { unlockAt: to, released: false });
          } else assert.isNotNull(err, where);
        } else {
          const err = c.release(who, v.key);
          if (who === v.friend) {
            assert.isNull(err, where);
            v.released = true;
          } else assert.equal(err, "NotCosigner", where);
        }
      }
      counts[op] = (counts[op] ?? 0) + 1;
      for (const v of vaults) {
        const a = c.vault(v.key);
        if (!v.open) {
          assert.isNull(a, where + ": vault " + v.id + " should be closed");
          continue;
        }
        assert.equal(String(a!.unlock_at), String(v.unlockAt), where);
        assert.equal(a!.released_early, v.released, where);
      }
    }
    console.log("      actions", JSON.stringify(counts), "vaults", vaults.length, "withdrawn", vaults.filter((v) => !v.open).length);
  });
});
