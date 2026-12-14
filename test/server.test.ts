import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";

// Starts the real server on a spare port with a throwaway database and faucet key, a dummy CoinGecko key and a daily
// CoinGecko allowance of zero, so no request ever leaves the machine: a report request the per-visitor limit lets
// through gets 503 (allowance used up), and one it stops gets 429.

const dir = mkdtempSync(join(tmpdir(), "cooldown-server-test-"));
writeFileSync(join(dir, "faucet.json"), JSON.stringify([...Keypair.generate().secretKey]));
const wallet = () => Keypair.generate().publicKey.toBase58();

async function start(env: Record<string, string> = {}) {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "src/server.ts"], {
    env: { PATH: process.env.PATH ?? "", PORT: String(port), HOST: "127.0.0.1", COOLDOWN_DB: join(dir, port + ".db"), COOLDOWN_FAUCET: join(dir, "faucet.json"), COOLDOWN_DAILY_CALLS: "0", COINGECKO_API_KEY: "unused-by-these-tests", COOLDOWN_RPC: "http://127.0.0.1:9", ...env },
    stdio: "ignore",
  });
  const url = "http://127.0.0.1:" + port;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(url + "/api/config")).ok) return { url, child };
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  child.kill();
  throw new Error("server did not start");
}
const alive = async (url: string) => {
  try {
    return (await fetch(url + "/api/config")).ok;
  } catch {
    return false;
  }
};
const report = (url: string, headers: Record<string, string> = {}) => fetch(url + "/api/report?wallet=" + wallet() + "&tz=UTC", { headers }).then((r) => r.status);

describe("server", () => {
  const running: ChildProcess[] = [];
  const server = async (env?: Record<string, string>) => {
    const s = await start(env);
    running.push(s.child);
    return s.url;
  };
  after(() => {
    for (const c of running) c.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it("limits a visitor by its connection, whatever forwarding headers it sends (L1)", async () => {
    const url = await server();
    const statuses = [];
    for (let i = 0; i < 8; i++) statuses.push(await report(url, { "x-forwarded-for": "203.0.113." + i, "cf-connecting-ip": "198.51.100." + i }));
    assert.deepEqual(statuses, [503, 503, 503, 503, 503, 503, 429, 429]);
  });

  it("trusts the one header named in COOLDOWN_CLIENT_IP_HEADER, for a proxy on this machine (L1)", async () => {
    const url = await server({ COOLDOWN_CLIENT_IP_HEADER: "cf-connecting-ip" });
    const one = [];
    for (let i = 0; i < 7; i++) one.push(await report(url, { "cf-connecting-ip": "198.51.100.7", "x-forwarded-for": "203.0.113." + i }));
    assert.deepEqual(one, [503, 503, 503, 503, 503, 503, 429], "x-forwarded-for is ignored when another header is named");
    assert.equal(await report(url, { "cf-connecting-ip": "198.51.100.8" }), 503, "a different visitor has its own allowance");
  });

  it("takes the last address in a named header that proxies append to, such as x-forwarded-for (L1)", async () => {
    const url = await server({ COOLDOWN_CLIENT_IP_HEADER: "x-forwarded-for" });
    const statuses = [];
    for (let i = 0; i < 7; i++) statuses.push(await report(url, { "x-forwarded-for": "203.0.113." + i + ", 198.51.100.9" }));
    assert.deepEqual(statuses, [503, 503, 503, 503, 503, 503, 429], "the addresses a client wrote before the proxy's own are ignored");
  });

  it("trusts the named header from any peer only with COOLDOWN_TRUST_PROXY=1, for a host's proxy (Railway)", async () => {
    const lan = Object.values(networkInterfaces()).flat().find((i) => i && !i.internal && i.family === "IPv4")?.address;
    if (!lan) return;
    const reach = (url: string) => url.replace("127.0.0.1", lan);
    const by = (env: Record<string, string>) => server({ ...env, HOST: "0.0.0.0", COOLDOWN_CLIENT_IP_HEADER: "x-real-ip" }).then(reach);
    const trusted = await by({ COOLDOWN_TRUST_PROXY: "1" });
    const a = [];
    for (let i = 0; i < 7; i++) a.push(await report(trusted, { "x-real-ip": "198.51.100.20" }));
    assert.deepEqual(a, [503, 503, 503, 503, 503, 503, 429]);
    assert.equal(await report(trusted, { "x-real-ip": "198.51.100.21" }), 503, "another address has its own allowance");
    const untrusted = await by({});
    const b = [];
    for (let i = 0; i < 7; i++) b.push(await report(untrusted, { "x-real-ip": "198.51.100." + (30 + i) }));
    assert.deepEqual(b, [503, 503, 503, 503, 503, 503, 429], "a non-loopback peer's header is ignored without the flag");
  });

  it("answers a malformed path with 400 and keeps serving (L2)", async () => {
    const url = await server();
    for (const path of ["/%", "/%E0%A4%A", "/site/%ZZ.js"]) {
      const status = await fetch(url + path).then((r) => r.status, () => 0);
      assert.equal(status, 400, path);
    }
    assert.ok(await alive(url), "the server is still up after malformed paths");
  });
});
