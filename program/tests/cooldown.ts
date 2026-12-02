import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { assert } from "chai";
import { createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Cooldown } from "../target/types/cooldown";

const { PublicKey, Keypair, SystemProgram, LAMPORTS_PER_SOL, SYSVAR_CLOCK_PUBKEY } = anchor.web3;
type Key = anchor.web3.PublicKey;
type Signer = anchor.web3.Keypair;

describe("cooldown", () => {
  const provider = anchor.AnchorProvider.env();
  anchor.setProvider(provider);
  const program = anchor.workspace.cooldown as Program<Cooldown>;
  const conn = provider.connection;
  const payer = (provider.wallet as anchor.Wallet).payer;
  const owner = Keypair.generate();
  const friend = Keypair.generate();
  const mallory = Keypair.generate();

  const id8 = (id: number) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(id));
    return b;
  };
  const vaultOf = (who: Key, id: number) => PublicKey.findProgramAddressSync([Buffer.from("vault"), who.toBuffer(), id8(id)], program.programId)[0];
  const tokensOf = (vault: Key) => PublicKey.findProgramAddressSync([Buffer.from("tokens"), vault.toBuffer()], program.programId)[0];
  const chainNow = async () => Number((await conn.getAccountInfo(SYSVAR_CLOCK_PUBKEY))!.data.readBigInt64LE(32));
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  const lock = (who: Signer, id: number, amount: number, unlockAt: number, cosigner: Key | null = null) =>
    program.methods
      .lockSol(new BN(id), new BN(amount), new BN(unlockAt), cosigner)
      .accountsPartial({ owner: who.publicKey, vault: vaultOf(who.publicKey, id), systemProgram: SystemProgram.programId })
      .signers([who])
      .rpc();
  const release = (who: Signer, vault: Key) => program.methods.releaseEarly().accountsPartial({ cosigner: who.publicKey, vault }).signers([who]).rpc();
  const withdraw = (who: Signer, vault: Key) => program.methods.withdrawSol().accountsPartial({ owner: who.publicKey, vault }).signers([who]).rpc();
  const extend = (who: Signer, vault: Key, unlockAt: number) =>
    program.methods.extend(new BN(unlockAt)).accountsPartial({ owner: who.publicKey, vault }).signers([who]).rpc();

  const expectError = async (p: Promise<unknown>, code: string | RegExp) => {
    try {
      await p;
    } catch (e: any) {
      const text = `${e?.error?.errorCode?.code ?? ""} ${e?.message ?? ""} ${(e?.logs ?? []).join(" ")}`;
      if (typeof code === "string") assert.include(text, code);
      else assert.match(text, code);
      return;
    }
    assert.fail(`expected ${code}`);
  };
  const notYours = /ConstraintSeeds|ConstraintHasOne/;

  before(async () => {
    for (const k of [owner, friend, mallory]) {
      const sig = await conn.requestAirdrop(k.publicKey, 10 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction({ signature: sig, ...(await conn.getLatestBlockhash()) }, "confirmed");
    }
  });

  it("locks SOL and refuses to give it back early", async () => {
    const vault = vaultOf(owner.publicKey, 1);
    await lock(owner, 1, LAMPORTS_PER_SOL / 2, (await chainNow()) + 3600);
    const v = await program.account.vault.fetch(vault);
    assert.ok(v.owner.equals(owner.publicKey));
    assert.equal(v.amount.toNumber(), LAMPORTS_PER_SOL / 2);
    assert.isNull(v.mint);
    assert.isNull(v.cosigner);
    assert.isFalse(v.releasedEarly);
    assert.isAtLeast(await conn.getBalance(vault), LAMPORTS_PER_SOL / 2);
    await expectError(withdraw(owner, vault), "StillLocked");
  });

  it("refuses an empty lock, a lock that ends in the past and one longer than a year", async () => {
    const now = await chainNow();
    await expectError(lock(owner, 2, 0, now + 60), "ZeroAmount");
    await expectError(lock(owner, 2, 1000, now - 60), "UnlockInPast");
    await expectError(lock(owner, 2, 1000, now + 400 * 86400), "TooLong");
    await expectError(lock(owner, 2, 1000, now + 60, owner.publicKey), "CosignerIsOwner");
  });

  it("only lets the owner make a lock longer, never shorter", async () => {
    const vault = vaultOf(owner.publicKey, 1);
    const unlockAt = (await program.account.vault.fetch(vault)).unlockAt.toNumber();
    await expectError(extend(owner, vault, unlockAt - 10), "CanOnlyExtend");
    await expectError(extend(mallory, vault, unlockAt + 600), notYours);
    await extend(owner, vault, unlockAt + 600);
    assert.equal((await program.account.vault.fetch(vault)).unlockAt.toNumber(), unlockAt + 600);
  });

  it("refuses a withdrawal signed by another wallet", async () => {
    await expectError(withdraw(mallory, vaultOf(owner.publicKey, 1)), notYours);
  });

  it("lets the named friend release a lock early, and nobody else", async () => {
    const vault = vaultOf(owner.publicKey, 3);
    await lock(owner, 3, LAMPORTS_PER_SOL, (await chainNow()) + 8 * 3600, friend.publicKey);
    await expectError(release(mallory, vault), "NotCosigner");
    await expectError(release(owner, vault), "NotCosigner");
    await expectError(withdraw(owner, vault), "StillLocked");
    await release(friend, vault);
    assert.isTrue((await program.account.vault.fetch(vault)).releasedEarly);
    const before = await conn.getBalance(owner.publicKey);
    await withdraw(owner, vault);
    assert.isNull(await conn.getAccountInfo(vault));
    assert.isAbove(await conn.getBalance(owner.publicKey), before + LAMPORTS_PER_SOL - 20_000);
  });

  it("opens by itself once the unlock time has passed", async () => {
    const vault = vaultOf(owner.publicKey, 4);
    const unlockAt = (await chainNow()) + 3;
    await lock(owner, 4, LAMPORTS_PER_SOL / 10, unlockAt);
    for (let i = 0; i < 60 && (await chainNow()) < unlockAt; i++) await sleep(500);
    await withdraw(owner, vault);
    assert.isNull(await conn.getAccountInfo(vault));
  });

  it("locks a token and gives all of it back", async () => {
    const mint = await createMint(conn, payer, payer.publicKey, null, 6);
    const ownerTokens = (await getOrCreateAssociatedTokenAccount(conn, payer, mint, owner.publicKey)).address;
    await mintTo(conn, payer, mint, ownerTokens, payer, 1_000_000_000);
    const vault = vaultOf(owner.publicKey, 5);
    const vaultTokens = tokensOf(vault);
    await program.methods
      .lockToken(new BN(5), new BN(250_000_000), new BN((await chainNow()) + 3600), friend.publicKey)
      .accountsPartial({ owner: owner.publicKey, vault, mint, ownerTokens, vaultTokens, tokenProgram: TOKEN_PROGRAM_ID, systemProgram: SystemProgram.programId })
      .signers([owner])
      .rpc();
    assert.equal((await getAccount(conn, vaultTokens)).amount, 250_000_000n);
    assert.equal((await getAccount(conn, ownerTokens)).amount, 750_000_000n);
    const withdrawToken = () =>
      program.methods
        .withdrawToken()
        .accountsPartial({ owner: owner.publicKey, vault, mint, vaultTokens, ownerTokens, tokenProgram: TOKEN_PROGRAM_ID })
        .signers([owner])
        .rpc();
    await expectError(withdrawToken(), "StillLocked");
    await expectError(withdraw(owner, vault), "WrongAsset");
    await release(friend, vault);
    const malloryTokens = (await getOrCreateAssociatedTokenAccount(conn, payer, mint, mallory.publicKey)).address;
    await expectError(
      program.methods.withdrawToken().accountsPartial({ owner: mallory.publicKey, vault, mint, vaultTokens, ownerTokens: malloryTokens, tokenProgram: TOKEN_PROGRAM_ID }).signers([mallory]).rpc(),
      notYours,
    );
    await expectError(
      program.methods.withdrawToken().accountsPartial({ owner: owner.publicKey, vault, mint, vaultTokens, ownerTokens: malloryTokens, tokenProgram: TOKEN_PROGRAM_ID }).signers([owner]).rpc(),
      "ConstraintTokenOwner",
    );
    await withdrawToken();
    assert.equal((await getAccount(conn, ownerTokens)).amount, 1_000_000_000n);
    assert.isNull(await conn.getAccountInfo(vaultTokens));
    assert.isNull(await conn.getAccountInfo(vault));
  });

  it("refuses Token-2022 mints", async () => {
    const mint = await createMint(conn, payer, payer.publicKey, null, 6, undefined, undefined, TOKEN_2022_PROGRAM_ID);
    const ownerTokens = (await getOrCreateAssociatedTokenAccount(conn, payer, mint, owner.publicKey, false, undefined, undefined, TOKEN_2022_PROGRAM_ID)).address;
    await mintTo(conn, payer, mint, ownerTokens, payer, 1_000_000, [], undefined, TOKEN_2022_PROGRAM_ID);
    const vault = vaultOf(owner.publicKey, 6);
    await expectError(
      program.methods
        .lockToken(new BN(6), new BN(1_000), new BN((await chainNow()) + 3600), null)
        .accountsPartial({ owner: owner.publicKey, vault, mint, ownerTokens, vaultTokens: tokensOf(vault), tokenProgram: TOKEN_2022_PROGRAM_ID, systemProgram: SystemProgram.programId })
        .signers([owner])
        .rpc(),
      /AccountOwnedByWrongProgram|InvalidProgramId/,
    );
    assert.isNull(await conn.getAccountInfo(vault));
  });

  it("locks a released vault again when the owner makes it longer", async () => {
    const vault = vaultOf(owner.publicKey, 7);
    const unlockAt = (await chainNow()) + 3600;
    await lock(owner, 7, LAMPORTS_PER_SOL / 10, unlockAt, friend.publicKey);
    await release(friend, vault);
    await extend(owner, vault, unlockAt + 60);
    assert.isFalse((await program.account.vault.fetch(vault)).releasedEarly);
    await expectError(withdraw(owner, vault), "StillLocked");
    await expectError(extend(owner, vault, (await chainNow()) - 5), "CanOnlyExtend");
  });

  // Model-based check: random locks, extensions, releases, withdrawals and waits by the owner, the friend and a stranger,
  // each compared with what the rules allow. Re-run a failure with COOLDOWN_SEED=<seed>.
  it("follows the rules across a random sequence of actions", async () => {
    const seed = Number(process.env.COOLDOWN_SEED ?? Date.now() % 2 ** 31);
    console.log("      property seed", seed);
    let state = seed;
    const rand = () => {
      state = (state + 0x6d2b79f5) | 0;
      let x = Math.imul(state ^ (state >>> 15), 1 | state);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(xs: T[]): T => xs[Math.floor(rand() * xs.length)];
    const failure = async (p: Promise<unknown>) => {
      try {
        await p;
        return null;
      } catch (e: any) {
        return `${e?.error?.errorCode?.code ?? ""} ${e?.message ?? ""}`;
      }
    };
    type Model = { id: number; key: Key; owner: Signer; cosigner: Signer | null; unlockAt: number; released: boolean; open: boolean; amount: number };
    const vaults: Model[] = [];
    const strangerStart = await conn.getBalance(mallory.publicKey);
    let nextId = 100;
    const counts: Record<string, number> = {};
    for (let step = 0; step < 50; step++) {
      const live = vaults.filter((v) => v.open);
      const op = live.length === 0 || rand() < 0.2 ? "lock" : pick(["extend", "release", "withdraw", "withdraw", "wait", "wait"]);
      const before = await chainNow();
      const where = `seed ${seed} step ${step} ${op}`;
      if (op === "lock") {
        const who = pick([owner, friend]);
        const cosigner = rand() < 0.5 ? pick([owner, friend, mallory].filter((p) => p !== who)) : null;
        const v: Model = { id: nextId++, key: PublicKey.default, owner: who, cosigner, unlockAt: before + 2 + Math.floor(rand() * 6), released: false, open: true, amount: 1_000_000 + Math.floor(rand() * 1_000_000) };
        v.key = vaultOf(who.publicKey, v.id);
        await lock(who, v.id, v.amount, v.unlockAt, cosigner?.publicKey ?? null);
        vaults.push(v);
      } else if (op === "wait") {
        await sleep(1000 + rand() * 2000);
      } else {
        const v = pick(live);
        const who = pick([owner, friend, mallory]);
        if (op === "extend") {
          const to = v.unlockAt + Math.floor(rand() * 8) - 2;
          const err = await failure(extend(who, v.key, to));
          const after = await chainNow();
          if (who !== v.owner || to <= v.unlockAt || to < before) assert.isNotNull(err, where);
          else if (to > after + 1) assert.isNull(err, `${where}: ${err}`);
          if (!err) Object.assign(v, { unlockAt: to, released: false });
        } else if (op === "release") {
          const err = await failure(release(who, v.key));
          if (v.cosigner === who) assert.isNull(err, `${where}: ${err}`);
          else assert.include(err ?? "", "NotCosigner", where);
          if (!err) v.released = true;
        } else {
          const ownerBefore = await conn.getBalance(v.owner.publicKey);
          const err = await failure(withdraw(who, v.key));
          const after = await chainNow();
          if (who !== v.owner) assert.isNotNull(err, where);
          else if (v.released || v.unlockAt < before) assert.isNull(err, `${where}: ${err}`);
          else if (v.unlockAt > after + 1) assert.include(err ?? "", "StillLocked", where);
          if (!err) {
            v.open = false;
            assert.isAbove(await conn.getBalance(v.owner.publicKey), ownerBefore + v.amount - 10_000, where);
          }
        }
      }
      counts[op] = (counts[op] ?? 0) + 1;
      for (const v of vaults) {
        const info = await conn.getAccountInfo(v.key);
        if (!v.open) {
          assert.isNull(info, `${where}: vault ${v.id} should be closed`);
          continue;
        }
        const a = await program.account.vault.fetch(v.key);
        assert.equal(a.unlockAt.toNumber(), v.unlockAt, `${where}: unlock time of vault ${v.id}`);
        assert.equal(a.releasedEarly, v.released, `${where}: release flag of vault ${v.id}`);
        assert.equal(a.cosigner?.toBase58() ?? null, v.cosigner?.publicKey.toBase58() ?? null, where);
        assert.isAtLeast(info!.lamports, v.amount, where);
      }
    }
    assert.isAtMost(await conn.getBalance(mallory.publicKey), strangerStart, "a stranger never gains lamports");
    console.log("      actions", JSON.stringify(counts), "vaults", vaults.length, "withdrawn", vaults.filter((v) => !v.open).length);
  });
});
