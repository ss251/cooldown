import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FEE_RESERVE, fundsMessage } from "../site/funds.js";

// A judge whose demo wallet could not be funded used to see a 0 SOL wallet, a lock form, and, after pressing Lock,
// Solana's "may not be used to pay transaction fees". The page now says in plain words what is missing and what to do.

const SOL = 1_000_000_000;
const limit = "This network has made several demo wallets today.";

describe("funds message", () => {
  it("says nothing when the wallet can pay the amount and the fee", () => {
    assert.equal(fundsMessage({ lamports: 0.05 * SOL, need: 0.02 * SOL + FEE_RESERVE, kind: "demo" }), null);
  });

  it("explains an empty demo wallet in plain words: what happened, what is needed, what to do", () => {
    const m = fundsMessage({ lamports: 0, need: 0.02 * SOL + FEE_RESERVE, kind: "demo", faucet: limit });
    assert.ok(m);
    assert.match(m.text, /has 0 devnet SOL/);
    assert.match(m.text, /needs about 0\.03 /);
    assert.ok(m.text.includes(limit));
    assert.ok(m.steps.some((s) => /Phantom/.test(s)));
    assert.ok(m.steps.some((s) => /faucet\.solana\.com/.test(s)));
    assert.doesNotMatch(JSON.stringify(m), /pay transaction fees/);
  });

  it("catches a wallet that can pay the amount but not the fee and the vault's rent", () => {
    const m = fundsMessage({ lamports: 0.02 * SOL, need: 0.02 * SOL + FEE_RESERVE, kind: "demo" });
    assert.ok(m);
    assert.match(m.text, /has 0\.02 devnet SOL/);
  });

  it("tells a Phantom user to get test SOL, not to make a demo wallet", () => {
    const m = fundsMessage({ lamports: 0, need: FEE_RESERVE, kind: "phantom" });
    assert.ok(m);
    assert.ok(m.steps.some((s) => /faucet\.solana\.com/.test(s)));
    assert.ok(!m.steps.some((s) => /demo wallet/i.test(s)));
  });
});
