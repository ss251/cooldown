import { createServer, type Server } from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";

// Starts the real server against a stand-in for CoinGecko that counts what reaches it, so what a visitor can make the
// server spend is measured, not guessed. Nothing leaves the machine.

const EXAMPLE = "9qpEqYfVpAbUdWAuj9b9UahhZ6kHeFRyMbJECZEyvwst";
const dir = mkdtempSync(join(tmpdir(), "cooldown-limits-test-"));
writeFileSync(join(dir, "faucet.json"), JSON.stringify([...Keypair.generate().secretKey]));
const wallet = () => Keypair.generate().publicKey.toBase58();
const running: ChildProcess[] = [];
const stubs: Server[] = [];
after(() => {
  for (const c of running) c.kill();
  for (const s of stubs) s.close();
  rmSync(dir, { recursive: true, force: true });
});

async function rig(env: Record<string, string> = {}, delayMs = 0) {
  const builds: string[] = [];
  let inFlight = new Set<string>();
  let peak = 0;
  const stub = createServer((req, res) => {
    const wallet = req.url?.match(/wallets\/([^/]+)\//)?.[1] ?? "?";
    if (req.url?.includes("/pnl")) builds.push(wallet);
    inFlight.add(wallet);
    peak = Math.max(peak, inFlight.size);
    setTimeout(() => {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [], links: { next: null }, meta: {} }));
      if (req.url?.includes("/balances")) inFlight.delete(wallet);
    }, delayMs);
  }).listen(0);
  stubs.push(stub);
  await new Promise((r) => stub.once("listening", r));
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.ts"], {
    env: { PATH: process.env.PATH ?? "", PORT: String(port), HOST: "127.0.0.1", COOLDOWN_DB: join(dir, port + ".db"), COOLDOWN_FAUCET: join(dir, "faucet.json"), COINGECKO_API_KEY: "unused", COOLDOWN_RPC: "http://127.0.0.1:9", COOLDOWN_CG_BASE: "http://127.0.0.1:" + (stub.address() as any).port, ...env },
    stdio: "ignore",
  });
  running.push(child);
  const url = "http://127.0.0.1:" + port;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url + "/api/config")).ok) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  return { url, builds, peak: () => peak };
}
const get = (url: string, w: string, tz = "UTC") => fetch(`${url}/api/report?wallet=${w}&tz=${encodeURIComponent(tz)}`).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

describe("what a visitor can make the server spend", () => {
  it("builds the example wallet's report for only a few time zones an hour, however many spellings one visitor sends (W-1)", async () => {
    const { url, builds } = await rig({ COOLDOWN_REPORTS_PER_IP: "3", COOLDOWN_EXAMPLE_BUILDS_PER_HOUR: "2" });
    const zones = ["Europe/London", "Europe/Paris", "Asia/Tokyo", "America/New_York", "Australia/Sydney", "Africa/Cairo", "Asia/Dubai", "America/Chicago", "Asia/Singapore", "Europe/Berlin"];
    const answers = [];
    for (const z of zones) for (const spelling of [z, z.toLowerCase(), z.toUpperCase()]) answers.push(await get(url, EXAMPLE, spelling));
    assert.ok(answers.every((a) => a.status === 200), "the example wallet always answers");
    assert.ok(builds.length <= 4, `the stand-in saw ${builds.length} report builds for 30 spellings of 10 zones`);
    assert.ok(answers.some((a) => a.body.tz === "UTC"), "when the allowance for other zones is used up, the example is shown in UTC");
  });

  it("answers in UTC, on the one UTC cache key, for the fixed-offset and legacy zones the zone list lacks (N1)", async () => {
    const { url, builds } = await rig();
    const unlisted = ["Etc/GMT-3", "Etc/GMT+5", "Etc/GMT-14", "Etc/GMT+12", "CST6CDT", "EST5EDT", "MST7MDT", "PST8PDT"];
    const answers = [];
    for (const z of unlisted) answers.push({ z, ...(await get(url, EXAMPLE, z)) });
    for (const a of answers) {
      assert.equal(a.status, 200, a.z);
      assert.equal(a.body.tz, "UTC", a.z);
    }
    assert.equal(builds.length, 1, `${builds.length} report builds for ${unlisted.length} unlisted zones`);
  });

  it("builds the example wallet for a zone other than UTC only while the day's CoinGecko allowance lasts (W-1b)", async () => {
    const { url, builds } = await rig({ COOLDOWN_DAILY_CALLS: "1" });
    assert.equal((await get(url, EXAMPLE, "UTC")).status, 200);
    const before = builds.length;
    const answers = [];
    for (const z of ["Europe/London", "Asia/Tokyo", "America/New_York"]) answers.push(await get(url, EXAMPLE, z));
    assert.ok(answers.every((a) => a.status === 200 && a.body.tz === "UTC"), JSON.stringify(answers.map((a) => [a.status, a.body.tz])));
    assert.equal(builds.length, before, "no extra CoinGecko builds once the allowance is used");
  });

  it("treats 'utc', 'UTC' and 'Utc' as one report", async () => {
    const { url, builds } = await rig();
    for (const z of ["UTC", "utc", "Utc"]) assert.equal((await get(url, EXAMPLE, z)).status, 200);
    assert.equal(builds.length, 1);
  });

  it("refuses a time zone that is not a named zone", async () => {
    const { url } = await rig();
    for (const z of ["+05:30", "Not/AZone", "GMT+99", ""]) assert.equal((await get(url, EXAMPLE, z)).status, 400, JSON.stringify(z));
  });

  it("builds no more reports at once than COOLDOWN_MAX_JOBS and answers the rest 'busy' (W-2)", async () => {
    const { url, peak } = await rig({ COOLDOWN_MAX_JOBS: "2", COOLDOWN_REPORTS_PER_IP: "100" }, 600);
    const answers = await Promise.all(Array.from({ length: 8 }, () => get(url, wallet())));
    const busy = answers.filter((a) => a.status === 503).length;
    assert.equal(busy, 6, JSON.stringify(answers.map((a) => a.status)));
    assert.ok(peak() <= 2, `${peak()} reports were being built at once`);
    assert.equal((await get(url, wallet())).status, 200, "and it takes new work once the first two are done");
  });

  it("sends the same security headers on the page and on the API, and refuses a demo-wallet request from another site (W-7, W-8)", async () => {
    const { url } = await rig();
    for (const path of ["/", "/api/config"]) {
      const r = await fetch(url + path);
      assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, path);
      assert.equal(r.headers.get("x-content-type-options"), "nosniff", path);
    }
    assert.match((await fetch(url)).headers.get("content-security-policy") ?? "", /connect-src [^;]*https:[^;]*wss:/, "web3.js confirms transactions over a websocket, so the policy must allow wss:");
    const post = (origin: string | null) => fetch(url + "/api/demo-wallet", { method: "POST", headers: { "content-type": "text/plain", ...(origin ? { origin } : {}) }, body: JSON.stringify({ address: wallet() }) }).then((r) => r.status);
    assert.equal(await post("https://evil.example"), 403);
    assert.equal(await post("null"), 403);
    assert.notEqual(await post(url), 403, "the page's own origin is let through");
    assert.notEqual(await post(null), 403, "a request with no Origin (curl, the check script) is let through");
  });

  it("refuses to start when a limit setting is not a number, instead of switching the limit off (W-9)", async () => {
    for (const env of [{ COOLDOWN_REPORTS_PER_IP: "six" }, { COOLDOWN_DAILY_CALLS: "3,000" }]) {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.ts"], { env: { PATH: process.env.PATH ?? "", PORT: "0", COOLDOWN_DB: join(dir, "w9.db"), COOLDOWN_FAUCET: join(dir, "faucet.json"), COINGECKO_API_KEY: "unused", ...env }, stdio: "ignore" });
      const code = await new Promise((r) => child.on("exit", r));
      assert.notEqual(code, 0, JSON.stringify(env));
    }
  });
});
