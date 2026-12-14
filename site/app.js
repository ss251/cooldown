import * as chain from "./chain.js";
import { FEE_RESERVE, fundsMessage } from "./funds.js";

const W = window.solanaWeb3;
const $ = (selector) => document.querySelector(selector);
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
const LAMPORTS = 1e9;
let config;
let wallet = null;
let notice = "";
let skew = 0;
let faucetProblem = "";
let refreshing = false;
const withdrawn = new Set();

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const short = (a) => String(a).slice(0, 4) + "…" + String(a).slice(-4);
const money = (x) => (x < 0 ? "−" : "") + "$" + Math.round(Math.abs(x)).toLocaleString("en-US");
const signedMoney = (x) => (x > 0 ? "+" : "") + money(x);
const sol = (lamports) => (Number(lamports) / LAMPORTS).toLocaleString("en-US", { maximumFractionDigits: 4 });
const day = (t) => new Date(t * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
const when = (t) => new Date(t * 1000).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const clock = (t) => new Date(t * 1000).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
const left = (s) => {
  if (s < 120) return Math.max(1, s) + " s";
  const h = Math.floor(s / 3600);
  const m = Math.max(1, Math.ceil((s % 3600) / 60));
  return h ? h + " h " + m + " min" : m + " min";
};
const nowSec = () => Math.floor(Date.now() / 1000) + skew;
const syncClock = async () => (skew = (await chain.chainTime()) - Math.floor(Date.now() / 1000));
const link = (href, label) => '<a href="' + href + '" target="_blank" rel="noopener">' + label + "</a>";
const offline = (out, e) => (out.innerHTML = '<p class="error">Solana devnet didn\'t answer: ' + esc(e?.message ?? JSON.stringify(e)) + ". Try again in a moment.</p>");
const explorer = (kind, id) => "https://solscan.io/" + (kind === "tx" ? "tx" : "account") + "/" + id + "?cluster=devnet";
const slur = /n[i1]gg|f[a@]gg|k[i1]ke\b|ch[i1]nk|\bsp[i1]c\b|retard|tr[a@]nn(y|ie)|\bcoons?\b|wetback|\bg[o0]{2}k/i;
const tokenLink = (mint, symbols) => link("https://www.geckoterminal.com/solana/tokens/" + mint, esc(symbols[mint] && !slur.test(symbols[mint]) ? symbols[mint] : short(mint)));

// Step 1: the report.

async function showReport(address) {
  const box = $("#report");
  $("#wallet").value = address;
  location.hash = "wallet=" + address;
  box.innerHTML = '<p class="loading">Reading 90 days of trades for ' + short(address) + ' from CoinGecko… <span id="secs">0</span> s<br><span class="small muted">A busy wallet can take a minute.</span></p>';
  const started = Date.now();
  const timer = setInterval(() => {
    const el = $("#secs");
    if (el) el.textContent = String(Math.round((Date.now() - started) / 1000));
  }, 1000);
  try {
    const res = await fetch("/api/report?wallet=" + encodeURIComponent(address) + "&tz=" + encodeURIComponent(tz));
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? "Something went wrong.");
    box.innerHTML = renderReport(body);
  } catch (e) {
    box.innerHTML = '<p class="error">' + esc(e.message) + "</p>";
  } finally {
    clearInterval(timer);
  }
}

function renderReport(r) {
  const c = r.counts;
  if (!c.swaps) return "<p>No token swaps found for " + short(r.wallet) + " between " + day(r.window.from) + " and " + day(r.window.to) + ".</p>";
  const stat = (value, label, cls = "") => '<div class="stat"><b class="' + cls + '">' + value + "</b><span>" + label + "</span></div>";
  const examples = (f) =>
    f.examples.length
      ? "<details><summary>" + f.examples.length + " example" + (f.examples.length > 1 ? "s" : "") + '</summary><ul class="examples">' +
        f.examples.map((e) => '<li><span class="when">' + when(e.time) + "</span> " + tokenLink(e.token, r.symbols) + " · " + esc(e.text) + " · " + link("https://solscan.io/tx/" + e.tx, "transaction") + "</li>").join("") +
        "</ul></details>"
      : "";
  const findings = r.findings
    .map((f, i) => '<article class="finding' + (i === 0 && f.id === "after-loss" ? " lead" : "") + '"><h3>' + esc(f.title) + "</h3><p>" + esc(f.text) + "</p>" + examples(f) + "</article>")
    .join("");
  const context = [
    r.holdings ? "Holding now: " + money(r.holdings.value_usd) + " in " + r.holdings.tokens + " tokens." : "",
    r.all_time ? "CoinGecko's all-time figures for this wallet on Solana: " + signedMoney(r.all_time.realized_usd) + " realized, " + signedMoney(r.all_time.unrealized_usd) + " unrealized, across " + r.all_time.tokens.toLocaleString() + " tokens." : "",
  ].filter(Boolean);
  const d = c.dropped;
  return (
    '<div class="stats">' +
    stat(c.swaps.toLocaleString(), "swaps in " + c.tokens.toLocaleString() + " tokens") +
    stat(c.closed_positions.toLocaleString(), "positions closed") +
    stat(signedMoney(r.realized_usd), "realized gain or loss", r.realized_usd < 0 ? "neg" : "pos") +
    stat(money(r.bought_usd), "spent on buys") +
    "</div>" +
    '<p class="small muted">' + short(r.wallet) + " · " + day(r.window.from) + " to " + day(r.window.to) + " · times in " + esc(r.tz) + (r.window.complete ? "" : " · this wallet trades so often that only part of its history was read") + "</p>" +
    (findings || "<p>Not enough closed positions in this window to say anything about patterns.</p>") +
    (context.length ? '<p class="small muted">' + context.map(esc).join(" ") + "</p>" : "") +
    '<details class="method"><summary>How Cooldown counted</summary><ul>' +
    "<li>Trades come from CoinGecko's wallet trades endpoint: " + c.rows.toLocaleString() + " rows in " + c.transactions.toLocaleString() + " transactions. A swap routed through several pools becomes one buy or one sell.</li>" +
    "<li>Left out: " + d.anomalous + " transactions CoinGecko marks as anomalous, " + d.quoteOnly + " swaps between SOL and stablecoins, and " + d.unclear + " transactions that weren't a plain buy or sell.</li>" +
    "<li>A position runs from the first buy of a token until less than 1% of it is left. Gains and losses use the average price you paid. " + c.sells_with_unknown_cost + " sells of tokens bought before " + day(r.window.from) + " are left out, because what they cost isn't in the window.</li>" +
    "<li>Pool ages come from CoinGecko's pool data, and prices a day after a sale from CoinGecko's token price history.</li>" +
    "</ul></details>" +
    '<p class="small muted attribution">Trades, prices and pools ' + link("https://www.coingecko.com/en/api/?utm_source=cooldown&utm_medium=referral", "powered by CoinGecko API") + ". On-chain data provided by " + link("https://www.geckoterminal.com/?utm_source=cooldown&utm_medium=referral", "GeckoTerminal") + ".</p>" +
    '<p class="small muted">These numbers describe what the wallet did. They don\'t say why, and they aren\'t advice.</p>' +
    '<p class="cta">Want a pause button? <a href="#lock">Lock some SOL below ↓</a></p>'
  );
}

// Step 2: the vault.

function nextMorning() {
  const d = new Date();
  d.setHours(7, 0, 0, 0);
  if (d.getTime() - Date.now() < 15 * 60 * 1000) d.setDate(d.getDate() + 1);
  return Math.floor(d.getTime() / 1000);
}

async function topUp(w) {
  if ((await chain.balance(w.publicKey)) >= 0.01 * LAMPORTS) return;
  const res = await fetch("/api/demo-wallet", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ address: w.publicKey.toBase58() }) });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? "The demo faucet didn't answer.");
}

async function shortfall(out, need) {
  const m = fundsMessage({ lamports: await chain.balance(wallet.publicKey), need, kind: wallet.kind, faucet: faucetProblem });
  if (!m) return false;
  out.innerHTML = '<div class="error"><p>' + esc(m.text) + "</p><ul>" + m.steps.map((x) => "<li>" + esc(x) + "</li>").join("") + '</ul><p><button type="button" class="retry">Try again</button></p></div>';
  out.querySelector(".retry").onclick = () => useWallet(wallet).catch((e) => offline(out, e));
  return true;
}

async function useWallet(w) {
  wallet = w;
  const box = $("#signer");
  box.innerHTML = '<p class="muted">Getting test SOL for the demo wallet…</p>';
  faucetProblem = "";
  try {
    if (w.kind === "demo") await topUp(w);
  } catch (e) {
    faucetProblem = e.message;
  }
  await renderSigner();
  renderLockForm();
  if (faucetProblem) await shortfall($("#lock-result"), 0.01 * LAMPORTS);
  await renderVaults();
}

async function renderSigner() {
  const box = $("#signer");
  if (!wallet) {
    box.innerHTML =
      '<div class="choices"><button class="primary" id="use-demo">Use a demo wallet</button><button id="use-phantom-devnet">Connect Phantom</button></div>' +
      '<p class="hint">The demo wallet is a test key kept in this browser and topped up with 0.05 devnet SOL. To use Phantom, switch it to devnet first (Settings → Developer settings → Testnet mode).</p>';
    $("#use-demo").onclick = () => useWallet(chain.demoWallet("cooldown.demo"));
    $("#use-phantom-devnet").onclick = async () => {
      const w = await chain.phantomWallet().catch(() => null);
      if (!w) return void ($("#signer .hint").textContent = "Phantom isn't available in this browser. Use the demo wallet instead.");
      useWallet(w);
    };
    return;
  }
  const lamports = await chain.balance(wallet.publicKey);
  box.innerHTML =
    '<p class="signer">' + (wallet.kind === "demo" ? "Demo wallet " : "Phantom ") + link(explorer("address", wallet.publicKey.toBase58()), short(wallet.publicKey.toBase58())) + " · " + sol(lamports) + " devnet SOL</p>";
}

function renderLockForm() {
  const box = $("#vault-ui");
  box.innerHTML =
    '<form id="lock-form" class="lock-form">' +
    '<label>Amount <span class="row"><input name="amount" type="number" min="0.001" step="0.001" value="0.02" required /> SOL</span></label>' +
    '<fieldset><legend>Keep it locked until</legend>' +
    '<label><input type="radio" name="until" value="morning" checked /> ' + clock(nextMorning()) + " " + (new Date(nextMorning() * 1000).getDate() === new Date().getDate() ? "today" : "tomorrow") + "</label>" +
    '<label><input type="radio" name="until" value="3600" /> An hour from now</label>' +
    '<label><input type="radio" name="until" value="86400" /> A day from now</label>' +
    '<label><input type="radio" name="until" value="120" /> Two minutes from now (to watch it open)</label>' +
    '<label><input type="radio" name="until" value="custom" /> <input type="datetime-local" name="custom" /></label>' +
    "</fieldset>" +
    '<label>A friend who can release it early (optional)<input name="friend" placeholder="Their Solana address" autocomplete="off" spellcheck="false" /></label>' +
    '<p class="hint"><button type="button" class="link" id="demo-friend">Make a demo friend in this browser</button></p>' +
    '<button class="primary" type="submit">Lock it</button><div class="result" id="lock-result"></div></form>' +
    '<h3 class="vaults-title">Your vaults</h3><div id="vaults"><p class="muted">Loading…</p></div>';
  $("#demo-friend").onclick = () => ($("#lock-form").friend.value = chain.demoWallet("cooldown.friend").publicKey.toBase58());
  $("#lock-form").onsubmit = (e) => lock(e).catch((err) => offline($("#lock-result"), err));
}

function unlockTime(form) {
  const choice = form.until.value;
  if (choice === "morning") return nextMorning();
  if (choice === "custom") return Math.floor(new Date(form.custom.value).getTime() / 1000);
  return nowSec() + Number(choice);
}

async function lock(event) {
  event.preventDefault();
  notice = "";
  const form = event.target;
  const out = $("#lock-result");
  const lamports = Math.round(Number(form.amount.value) * LAMPORTS);
  const unlockAt = unlockTime(form);
  let friend = null;
  try {
    friend = form.friend.value.trim() ? new W.PublicKey(form.friend.value.trim()) : null;
  } catch {
    return void (out.innerHTML = '<p class="error">That friend address isn\'t a Solana address.</p>');
  }
  if (!(unlockAt > nowSec())) return void (out.innerHTML = '<p class="error">Pick an unlock time in the future.</p>');
  if (await shortfall(out, lamports + FEE_RESERVE)) return;
  out.innerHTML = '<p class="muted">Locking…</p>';
  const r = await chain.submit(wallet, [chain.lockSol(wallet.publicKey, Date.now(), lamports, unlockAt, friend)]);
  const problem = chain.programError(r.logs, r.err);
  out.innerHTML = r.err
    ? '<p class="error">The lock didn\'t go through: ' + esc(problem?.message ?? (typeof r.err === "string" ? r.err : JSON.stringify(r.err))) + "</p>"
    : '<p class="ok">Locked ' + sol(lamports) + " SOL until " + when(unlockAt) + ". " + link(explorer("tx", r.signature), "View the transaction") + "</p>";
  await renderSigner();
  await renderVaults();
}

function vaultState(v) {
  if (v.releasedEarly) return "Your friend released it early. You can withdraw now.";
  if (v.unlockAt <= nowSec()) return "Unlocked since " + when(v.unlockAt) + ".";
  return "Locked until <b>" + when(v.unlockAt) + '</b>, <span class="left" data-t="' + v.unlockAt + '">' + left(v.unlockAt - nowSec()) + "</span> from now.";
}

async function renderVaults(quiet = false) {
  const box = $("#vaults");
  if (!box) return;
  const [vaults] = await Promise.all([chain.vaultsOf(wallet.publicKey).then((all) => all.filter((v) => !v.mint && !withdrawn.has(v.address.toBase58()))), syncClock()]);
  if (quiet && box.querySelector(".vault .result:not(:empty)")) return;
  box.innerHTML = notice + (vaults.length
    ? vaults
        .map(
          (v, i) =>
            '<div class="vault" data-i="' + i + '"><div class="vault-head"><b>' + sol(v.amount) + " SOL</b> " + link(explorer("address", v.address.toBase58()), "vault " + short(v.address.toBase58())) + "</div>" +
            "<p>" + vaultState(v) + (v.friend ? " Friend: " + short(v.friend.toBase58()) + "." : "") + "</p>" +
            '<div class="actions"><button data-act="withdraw">Withdraw</button><button data-act="extend">Add an hour</button>' + (v.friend ? '<button data-act="share">Friend\'s link</button>' : "") + "</div>" +
            '<div class="result"></div></div>',
        )
        .join("")
    : '<p class="muted">' + (notice ? "No open vaults." : "No vaults yet.") + "</p>");
  box.querySelectorAll(".vault").forEach((el) => {
    const v = vaults[Number(el.dataset.i)];
    el.querySelectorAll("button").forEach((b) => (b.onclick = () => act(b.dataset.act, v, el.querySelector(".result")).catch((e) => offline(el.querySelector(".result"), e))));
  });
}

async function act(what, v, out) {
  if (what === "share") {
    const url = location.origin + location.pathname + "#release=" + v.address.toBase58();
    await navigator.clipboard?.writeText(url).catch(() => {});
    out.innerHTML = '<p class="small">Send this to your friend: <a href="' + esc(url) + '">' + esc(url) + "</a></p>";
    return;
  }
  if (what !== "share" && (await shortfall(out, FEE_RESERVE))) return;
  if (what === "extend") {
    out.innerHTML = '<p class="muted">Adding an hour…</p>';
    const r = await chain.submit(wallet, [chain.extend(wallet.publicKey, v.address, Math.max(v.unlockAt, nowSec()) + 3600)]);
    out.innerHTML = r.err ? '<p class="error">' + esc(chain.programError(r.logs, r.err)?.message ?? "That didn't work.") + "</p>" : "";
    return renderVaults();
  }
  if (what === "withdraw" || what === "force") {
    const ix = [chain.withdrawSol(wallet.publicKey, v.address)];
    if (what === "withdraw") {
      out.innerHTML = '<p class="muted">Asking Solana…</p>';
      const sim = await chain.simulate(wallet, ix);
      const problem = chain.programError(sim.logs, sim.err);
      if (sim.err && problem?.code === "StillLocked") {
        const hour = new Date(v.unlockAt * 1000).getHours();
        const night = new Date().getHours() >= 20 || new Date().getHours() < 5;
        out.innerHTML =
          '<div class="refusal"><p class="big">Locked until ' + clock(v.unlockAt) + ". " + (night && hour >= 5 && hour <= 10 ? "Go to bed." : "Come back then.") + "</p>" +
          "<p>The Cooldown program refused the withdrawal: “" + esc(problem.message) + '.” <span class="mono">' + problem.code + "</span></p>" +
          '<button class="link" data-act="force">Send it anyway and see Solana reject it</button></div>';
        out.querySelector("button").onclick = () => act("force", v, out).catch((e) => offline(out, e));
        return;
      }
    } else out.innerHTML = '<p class="muted">Sending…</p>';
    const r = await chain.submit(wallet, ix, { skipPreflight: what === "force" });
    if (r.err) {
      const problem = chain.programError(r.logs, r.err);
      out.innerHTML =
        '<div class="refusal"><p>Solana rejected the transaction: “' + esc(problem?.message ?? JSON.stringify(r.err)) + ".” " + (r.signature ? link(explorer("tx", r.signature), "See it on Solscan") : "") + "</p></div>";
      return;
    }
    withdrawn.add(v.address.toBase58());
    notice = '<p class="ok">Withdrew ' + sol(v.amount) + " SOL back to your wallet. " + link(explorer("tx", r.signature), "View the transaction") + "</p>";
    await renderSigner();
    return renderVaults();
  }
}

// A friend's page: #release=<vault address>.

async function friendPage(address) {
  const card = $("#friend");
  card.hidden = false;
  let v = null;
  try {
    v = await chain.vault(new W.PublicKey(address));
  } catch {}
  if (!v) return void (card.innerHTML = "<h2>A friend's cooldown</h2><p>This vault doesn't exist any more. It may already have been withdrawn.</p>");
  card.innerHTML =
    "<h2>A friend's cooldown</h2><p>" + short(v.owner.toBase58()) + " locked <b>" + sol(v.amount) + " SOL</b> until <b>" + when(v.unlockAt) + "</b> and named " +
    (v.friend ? short(v.friend.toBase58()) : "nobody") + " as the friend who can release it early.</p>" +
    "<p>If you release it, they can withdraw it straight away. If you don't, the program keeps it locked until then.</p>" +
    (v.releasedEarly ? '<p class="ok">Already released.</p>' : '<div class="choices"><button class="primary" id="release-demo">Release it with this browser\'s demo friend</button><button id="release-phantom">Release it with Phantom</button></div>') +
    '<div class="result" id="release-result"></div>';
  const release = async (w) => {
    const out = $("#release-result");
    if (!v.friend || !w.publicKey.equals(v.friend)) return void (out.innerHTML = '<p class="error">This vault names a different friend (' + (v.friend ? short(v.friend.toBase58()) : "none") + "). Only that wallet can release it.</p>");
    out.innerHTML = '<p class="muted">Releasing…</p>';
    try {
      if (w.kind === "demo") await topUp(w);
    } catch (e) {
      return void (out.innerHTML = '<p class="error">' + esc(e.message) + "</p>");
    }
    const r = await chain.submit(w, [chain.releaseEarly(w.publicKey, v.address)]);
    out.innerHTML = r.err
      ? '<p class="error">' + esc(chain.programError(r.logs, r.err)?.message ?? "That didn't work.") + "</p>"
      : '<p class="ok">Released. Your friend can withdraw now. ' + link(explorer("tx", r.signature), "View the transaction") + "</p>";
  };
  $("#release-demo")?.addEventListener("click", () => release(chain.demoWallet("cooldown.friend")));
  $("#release-phantom")?.addEventListener("click", async () => {
    const w = await chain.phantomWallet().catch(() => null);
    if (w) release(w);
    else $("#release-result").innerHTML = '<p class="error">Phantom isn\'t available in this browser.</p>';
  });
}

async function main() {
  config = await (await fetch("/api/config")).json();
  await chain.init(config);
  await syncClock().catch(() => {});
  $("#program-link").href = explorer("address", config.program);
  $("#wallet-form").onsubmit = (e) => {
    e.preventDefault();
    const address = $("#wallet").value.trim();
    if (address) showReport(address);
  };
  $("#example").onclick = () => showReport(config.example);
  if (window.phantom?.solana || window.solana?.isPhantom) {
    $("#use-phantom").hidden = false;
    $("#use-phantom").onclick = async () => {
      const w = await chain.phantomWallet().catch(() => null);
      if (w) showReport(w.publicKey.toBase58());
    };
  }
  renderSigner();
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.get("release")) friendPage(hash.get("release"));
  if (hash.get("wallet")) showReport(hash.get("wallet"));
  setInterval(() => wallet && renderVaults(true), 30_000);
  setInterval(() => {
    const counters = [...document.querySelectorAll(".left")];
    counters.forEach((el) => (el.textContent = left(Number(el.dataset.t) - nowSec())));
    if (refreshing || !wallet || !counters.some((el) => Number(el.dataset.t) <= nowSec())) return;
    refreshing = true;
    renderVaults()
      .catch((e) => (console.error("refresh at unlock time failed", e), new Promise((r) => setTimeout(r, 5000))))
      .finally(() => (refreshing = false));
  }, 1000);
}

main();
