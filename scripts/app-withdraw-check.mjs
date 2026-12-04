// App-level withdraw check: drives the Cooldown site in headless Chrome the way a judge would, on devnet.
// "Use a demo wallet" -> lock 0.01 SOL for two minutes -> Withdraw (refused, the program's error on screen)
// -> "Send it anyway" (Solana rejects it on chain) -> wait for the unlock time -> Withdraw (succeeds).
// Each on-chain transaction is then read back from devnet and its block time compared with the unlock time.
// Usage: node scripts/app-withdraw-check.mjs [site url] [screenshot dir]
// COOLDOWN_CHECK_PROFILE=<dir> reuses a Chrome profile, and with it the same demo wallet, so repeat runs don't draw on the faucet.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [url = "http://127.0.0.1:8788/", outDir = "app-check"] = process.argv.slice(2);
const RPC = process.env.COOLDOWN_RPC ?? "https://api.devnet.solana.com";
const profile = process.env.COOLDOWN_CHECK_PROFILE ?? mkdtempSync(join(tmpdir(), "cooldown-check-"));
const port = 9300 + (process.pid % 500);
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chrome = spawn("google-chrome", ["--headless=new", "--disable-gpu", "--hide-scrollbars", "--remote-debugging-port=" + port, "--window-size=1280,900", "--user-data-dir=" + profile, "about:blank"], { stdio: "ignore" });
const out = { url, steps: [] };
const errors = [];

async function rpc(method, params) {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return (await res.json()).result;
}
async function landed(sig) {
  for (let i = 0; i < 20; i++) {
    const tx = await rpc("getTransaction", [sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
    if (tx) return { sig, blockTime: tx.blockTime, err: tx.meta.err };
    await sleep(1500);
  }
  throw new Error("transaction not found: " + sig);
}

try {
  let target;
  for (let i = 0; i < 60 && !target; i++) {
    await sleep(250);
    try {
      target = (await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()).find((t) => t.type === "page");
    } catch {}
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  let id = 0;
  const pending = new Map();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) pending.get(m.id)(m), pending.delete(m.id);
    if (m.method === "Runtime.exceptionThrown") errors.push(JSON.stringify(m.params.exceptionDetails).slice(0, 300));
  });
  const send = (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const js = async (expression) => {
    const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.result.exceptionDetails) throw new Error("page: " + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
    return r.result.result.value;
  };
  const until = async (expression, what, seconds = 60) => {
    for (let i = 0; i < seconds * 2; i++) {
      const v = await js(expression);
      if (v) return v;
      await sleep(500);
    }
    throw new Error("timed out waiting for " + what);
  };
  const shot = async (name) => {
    const box = await js("(() => { const r = document.querySelector('#lock').getBoundingClientRect(); return { x: 0, y: Math.max(0, r.top + scrollY - 16), width: 1280, height: r.height + 32 }; })()");
    const s = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true, clip: { ...box, scale: 1 } });
    const file = join(outDir, name + ".png");
    writeFileSync(file, Buffer.from(s.result.data, "base64"));
    return file;
  };
  const step = (name, detail) => out.steps.push({ name, ...detail });

  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setTimezoneOverride", { timezoneId: process.env.COOLDOWN_CHECK_TZ ?? "Asia/Kolkata" });
  await send("Page.navigate", { url });
  await until("!!document.querySelector('#use-demo')", "the demo wallet button");
  await js("document.querySelector('#use-demo').click()");
  await until("!!document.querySelector('#lock-form') && /devnet SOL/.test(document.querySelector('#signer').textContent)", "the demo wallet", 90);
  step("demo wallet", { signer: await js("document.querySelector('#signer .signer').textContent") });

  await js("(() => { const f = document.querySelector('#lock-form'); f.amount.value = '0.01'; f.querySelector('input[value=\"120\"]').checked = true; f.requestSubmit(); })()");
  const locked = await until("document.querySelector('#lock-result .ok, #lock-result .error')?.textContent", "the lock result", 90);
  if (!/^Locked/.test(locked)) throw new Error("lock failed: " + locked);
  const lockSig = await js("document.querySelector('#lock-result a').href.split('/tx/')[1].split('?')[0]");
  const unlockAt = await until("Math.max(0, ...[...document.querySelectorAll('.vault .left')].map((e) => Number(e.dataset.t)))", "the new vault");
  const vault = await js("[...document.querySelectorAll('.vault')].find((v) => v.querySelector('.left')?.dataset.t === '" + unlockAt + "').querySelector('.vault-head a').href.split('/account/')[1].split('?')[0]");
  const mine = "[...document.querySelectorAll('.vault')].find((v) => v.querySelector('.vault-head a').href.includes('" + vault + "'))";
  step("lock", { text: locked, vault, unlock_at: unlockAt, tx: lockSig });
  await shot("1-locked");

  await js(mine + ".querySelector('[data-act=withdraw]').click()");
  const refusal = await until(mine + ".querySelector('.refusal')?.innerText", "the refusal");
  if (!/still locked/i.test(refusal) || !/StillLocked/.test(refusal)) throw new Error("the refusal does not show the program's error: " + refusal);
  step("early withdraw (simulated)", { text: refusal });
  await shot("2-refused-early");

  await js(mine + ".querySelector('.refusal [data-act=force]').click()");
  const rejected = await until(mine + ".querySelector('.refusal')?.innerText.includes('Solana rejected') && " + mine + ".querySelector('.refusal').innerText", "the on-chain rejection", 90);
  const forcedSig = await js(mine + ".querySelector('.refusal a').href.split('/tx/')[1].split('?')[0]");
  const forced = await landed(forcedSig);
  if (!forced.err || forced.err.InstructionError?.[1]?.Custom !== 6003) throw new Error("the forced withdrawal did not fail with StillLocked on chain");
  if (forced.blockTime >= unlockAt) throw new Error("the forced withdrawal landed after the unlock time");
  step("early withdraw (sent anyway)", { text: rejected, tx: forcedSig, block_time: forced.blockTime, seconds_before_unlock: unlockAt - forced.blockTime });
  await shot("3-rejected-on-chain");

  await until(mine + "?.innerText.includes('Unlocked since')", "the vault to show as unlocked", 200);
  step("unlocked", { text: await js(mine + ".querySelector('p').innerText") });
  await shot("4-unlocked");
  await js(mine + ".querySelector('[data-act=withdraw]').click()");
  const withdrew = await until("document.querySelector('#vaults .ok')?.innerText", "the withdrawal", 90);
  if (!/^Withdrew 0.01 SOL/.test(withdrew)) throw new Error("unexpected withdrawal result: " + withdrew);
  const withdrawSig = await js("document.querySelector('#vaults .ok a').href.split('/tx/')[1].split('?')[0]");
  const done = await landed(withdrawSig);
  if (done.err || done.blockTime < unlockAt) throw new Error("the withdrawal is not a success at or after the unlock time");
  if (await js("!!" + mine)) throw new Error("the vault is still listed after the withdrawal");
  step("on-time withdraw", { text: withdrew, tx: withdrawSig, block_time: done.blockTime, seconds_after_unlock: done.blockTime - unlockAt });
  await shot("5-withdrawn");
  out.result = errors.length ? "fail" : "pass";
} catch (e) {
  out.result = "fail";
  out.error = e.message;
} finally {
  chrome.kill();
  out.page_errors = errors;
  console.log(JSON.stringify(out, null, 2));
  process.exitCode = out.result === "pass" ? 0 : 1;
}
