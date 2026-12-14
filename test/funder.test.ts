import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { openDb } from "../src/db.ts";
import { makeFunder } from "../src/funder.ts";

// A chain that answers after 250 ms, as a remote RPC does: the faucet's checks used to run before its record was
// written, so a burst of requests all passed them (W-3).

const SOL = 1_000_000_000;
const slow = (balance = 10 * SOL) => {
  const sent: string[] = [];
  return {
    sent,
    chain: {
      balance: async () => (await new Promise((r) => setTimeout(r, 250)), balance),
      send: async (to: { toBase58(): string }) => (await new Promise((r) => setTimeout(r, 250)), sent.push(to.toBase58()), "sig" + sent.length),
    },
  };
};
const db = () => openDb(":memory:") as DatabaseSync;
const wallet = () => Keypair.generate().publicKey.toBase58();

describe("faucet", () => {
  it("grants one visitor no more than its daily limit, even when the requests arrive together (W-3)", async () => {
    const { chain, sent } = slow();
    const fund = makeFunder(chain, { grant: 50_000_000, perIpPerDay: 3, perHour: 100 });
    const d = db();
    const results = await Promise.all(Array.from({ length: 40 }, () => fund(d, wallet(), "1.2.3.4")));
    assert.equal(results.filter((r) => r.status === "sent").length, 3);
    assert.equal(sent.length, 3);
    assert.equal(results.filter((r) => r.status === "limit").length, 37);
  });

  it("grants one address once when it asks five times at once", async () => {
    const { chain, sent } = slow();
    const fund = makeFunder(chain, { grant: 50_000_000, perIpPerDay: 3, perHour: 100 });
    const d = db();
    const address = wallet();
    const results = await Promise.all(Array.from({ length: 5 }, () => fund(d, address, "1.2.3.4")));
    assert.equal(sent.length, 1);
    assert.equal(results.filter((r) => r.status === "sent").length, 1);
    assert.deepEqual([...new Set(results.map((r) => r.status))].sort(), ["pending", "sent"]);
    assert.equal((await fund(d, address, "1.2.3.4")).status, "already");
  });

  it("caps the grants in an hour across all visitors", async () => {
    const { chain, sent } = slow();
    const fund = makeFunder(chain, { grant: 50_000_000, perIpPerDay: 3, perHour: 12 });
    const d = db();
    const results = await Promise.all(Array.from({ length: 40 }, (_, i) => fund(d, wallet(), "10.0.0." + i)));
    assert.equal(sent.length, 12);
    assert.equal(results.filter((r) => r.status === "busy").length, 28);
  });

  it("gives nothing and keeps no claim when the faucet is empty or the transfer fails", async () => {
    const d = db();
    const empty = makeFunder(slow(1000).chain, { grant: 50_000_000, perIpPerDay: 3, perHour: 12 });
    const a = wallet();
    assert.equal((await empty(d, a, "1.1.1.1")).status, "empty");
    const failing = makeFunder({ balance: async () => 10 * SOL, send: async () => Promise.reject(new Error("rpc down")) }, { grant: 50_000_000, perIpPerDay: 3, perHour: 12 });
    await assert.rejects(failing(d, a, "1.1.1.1"), /rpc down/);
    const ok = makeFunder(slow().chain, { grant: 50_000_000, perIpPerDay: 3, perHour: 12 });
    assert.equal((await ok(d, a, "1.1.1.1")).status, "sent", "the failed attempts did not use up the address or the visitor's allowance");
  });
});
