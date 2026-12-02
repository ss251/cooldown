import * as anchor from "@anchor-lang/core";
import { BN, Program } from "@anchor-lang/core";
import { assert } from "chai";
import { createMint, getAccount, getOrCreateAssociatedTokenAccount, mintTo, TOKEN_PROGRAM_ID } from "@solana/spl-token";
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

  const expectError = async (p: Promise<unknown>, code: string) => {
    try {
      await p;
    } catch (e: any) {
      const text = `${e?.error?.errorCode?.code ?? ""} ${e?.message ?? ""} ${(e?.logs ?? []).join(" ")}`;
      assert.include(text, code);
      return;
    }
    assert.fail(`expected ${code}`);
  };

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
  });

  it("only lets the owner make a lock longer, never shorter", async () => {
    const vault = vaultOf(owner.publicKey, 1);
    const unlockAt = (await program.account.vault.fetch(vault)).unlockAt.toNumber();
    await expectError(extend(owner, vault, unlockAt - 10), "CanOnlyExtend");
    await expectError(extend(mallory, vault, unlockAt + 600), "ConstraintHasOne");
    await extend(owner, vault, unlockAt + 600);
    assert.equal((await program.account.vault.fetch(vault)).unlockAt.toNumber(), unlockAt + 600);
  });

  it("refuses a withdrawal signed by another wallet", async () => {
    await expectError(withdraw(mallory, vaultOf(owner.publicKey, 1)), "ConstraintHasOne");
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
    await withdrawToken();
    assert.equal((await getAccount(conn, ownerTokens)).amount, 1_000_000_000n);
    assert.isNull(await conn.getAccountInfo(vaultTokens));
    assert.isNull(await conn.getAccountInfo(vault));
  });
});
