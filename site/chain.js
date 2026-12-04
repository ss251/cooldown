// Client for the Cooldown vault program, built on @solana/web3.js (loaded as window.solanaWeb3).
// Instructions are encoded by hand from the program's IDL: an 8-byte discriminator, then Borsh arguments.

const W = window.solanaWeb3;
const text = new TextEncoder();
let idl;
let programId;
let conn;

export async function init(config) {
  idl = await (await fetch("idl.json")).json();
  programId = new W.PublicKey(config.program);
  conn = new W.Connection(config.rpc, "confirmed");
}

const discriminator = (name) => Uint8Array.from(idl.instructions.find((i) => i.name === name).discriminator);
const le64 = (n, signed = false) => {
  const b = new Uint8Array(8);
  const v = new DataView(b.buffer);
  if (signed) v.setBigInt64(0, BigInt(n), true);
  else v.setBigUint64(0, BigInt(n), true);
  return b;
};
const join = (...parts) => {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const option = (key) => (key ? join(Uint8Array.of(1), key.toBytes()) : Uint8Array.of(0));
const signer = (pubkey, isWritable = true) => ({ pubkey, isSigner: true, isWritable });
const writable = (pubkey) => ({ pubkey, isSigner: false, isWritable: true });
const instruction = (name, keys, ...args) => new W.TransactionInstruction({ programId, keys, data: join(discriminator(name), ...args) });

export const vaultAddress = (owner, id) => W.PublicKey.findProgramAddressSync([text.encode("vault"), owner.toBytes(), le64(id)], programId)[0];
export const lockSol = (owner, id, lamports, unlockAt, friend) =>
  instruction("lock_sol", [signer(owner), writable(vaultAddress(owner, id)), { pubkey: W.SystemProgram.programId, isSigner: false, isWritable: false }], le64(id), le64(lamports), le64(unlockAt, true), option(friend));
export const extend = (owner, vault, unlockAt) => instruction("extend", [signer(owner, false), writable(vault)], le64(unlockAt, true));
export const releaseEarly = (friend, vault) => instruction("release_early", [signer(friend, false), writable(vault)]);
export const withdrawSol = (owner, vault) => instruction("withdraw_sol", [signer(owner), writable(vault)]);

function decodeVault(address, data, lamports) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let at = 8;
  const key = () => new W.PublicKey(data.slice(at, (at += 32)));
  const maybeKey = () => (data[at++] === 1 ? key() : null);
  const u64 = () => view.getBigUint64((at += 8) - 8, true);
  const i64 = () => Number(view.getBigInt64((at += 8) - 8, true));
  const owner = key();
  const id = u64();
  const mint = maybeKey();
  const amount = u64();
  const lockedAt = i64();
  const unlockAt = i64();
  const friend = maybeKey();
  const releasedEarly = data[at++] === 1;
  return { address, owner, id, mint, amount, lockedAt, unlockAt, friend, releasedEarly, lamports };
}

export async function vaultsOf(owner) {
  const found = await conn.getProgramAccounts(programId, { filters: [{ dataSize: 140 }, { memcmp: { offset: 8, bytes: owner.toBase58() } }] });
  return found.map(({ pubkey, account }) => decodeVault(pubkey, account.data, account.lamports)).sort((a, b) => a.unlockAt - b.unlockAt);
}

export async function vault(address) {
  const info = await conn.getAccountInfo(address);
  return info && info.owner.equals(programId) ? decodeVault(address, info.data, info.lamports) : null;
}

export const balance = (key) => conn.getBalance(key);

export async function chainTime() {
  const { data } = await conn.getAccountInfo(W.SYSVAR_CLOCK_PUBKEY);
  return Number(new DataView(data.buffer, data.byteOffset, data.byteLength).getBigInt64(32, true));
}

export function programError(logs = [], err = null) {
  const m = logs.join("\n").match(/Error Code: (\w+)\. Error Number: \d+\. Error Message: ([^\n]*?)\.?$/m);
  if (m) return { code: m[1], message: m[2] };
  const known = idl.errors.find((e) => e.code === err?.InstructionError?.[1]?.Custom);
  return known ? { code: known.name, message: known.msg.replace(/\.$/, "") } : null;
}

async function build(payer, instructions) {
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  return new W.Transaction({ feePayer: payer, blockhash, lastValidBlockHeight }).add(...instructions);
}

export async function simulate(wallet, instructions) {
  const r = await conn.simulateTransaction(await build(wallet.publicKey, instructions));
  return { err: r.value.err, logs: r.value.logs ?? [] };
}

export async function submit(wallet, instructions, { skipPreflight = false } = {}) {
  const tx = await build(wallet.publicKey, instructions);
  const signed = await wallet.signTransaction(tx);
  let signature;
  try {
    signature = await conn.sendRawTransaction(signed.serialize(), { skipPreflight });
  } catch (e) {
    return { signature: null, err: e.message, logs: e.logs ?? [] };
  }
  const { err } = await conn.confirmTransaction({ signature, blockhash: tx.recentBlockhash, lastValidBlockHeight: tx.lastValidBlockHeight }, "confirmed").then(
    ({ value }) => value,
    (e) => {
      if (e instanceof Error) throw e;
      return { err: e };
    },
  );
  const logs = err ? ((await conn.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }))?.meta?.logMessages ?? []) : [];
  return { signature, err, logs };
}

export function demoWallet(slot) {
  let secret = localStorage.getItem(slot);
  if (!secret) {
    secret = JSON.stringify([...W.Keypair.generate().secretKey]);
    localStorage.setItem(slot, secret);
  }
  const pair = W.Keypair.fromSecretKey(Uint8Array.from(JSON.parse(secret)));
  return {
    kind: "demo",
    publicKey: pair.publicKey,
    signTransaction: async (tx) => {
      tx.partialSign(pair);
      return tx;
    },
  };
}

export async function phantomWallet() {
  const provider = window.phantom?.solana ?? (window.solana?.isPhantom ? window.solana : null);
  if (!provider) return null;
  const { publicKey } = await provider.connect();
  return { kind: "phantom", publicKey: new W.PublicKey(publicKey.toString()), signTransaction: (tx) => provider.signTransaction(tx) };
}
