import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.ts";
import { CoinGecko } from "./cg.ts";
import { getReport } from "./analyze.ts";
import { fundDemoWallet, RPC } from "./faucet.ts";
import { setting } from "./setting.ts";
import { visitorKey } from "./visitor.ts";

const site = fileURLToPath(new URL("../site/", import.meta.url));
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const port = setting("PORT", 8788);
const host = process.env.HOST ?? "127.0.0.1";
const PROGRAM = "3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL";
const EXAMPLE = process.env.COOLDOWN_EXAMPLE ?? "9qpEqYfVpAbUdWAuj9b9UahhZ6kHeFRyMbJECZEyvwst";
const REPORTS_PER_IP_HOUR = setting("COOLDOWN_REPORTS_PER_IP", 6);
const DAILY_CALLS = setting("COOLDOWN_DAILY_CALLS", 3000);
const MAX_JOBS = setting("COOLDOWN_MAX_JOBS", 4);
const EXAMPLE_BUILDS_PER_HOUR = setting("COOLDOWN_EXAMPLE_BUILDS_PER_HOUR", 12);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const db = openDb();
const cg = new CoinGecko(db);
const running = new Map<string, Promise<unknown>>();
const asked = new Map<string, number[]>();

const SECURITY_HEADERS = {
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' https: wss:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};
const send = (res: ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { ...SECURITY_HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
const CLIENT_IP_HEADER = process.env.COOLDOWN_CLIENT_IP_HEADER?.toLowerCase();
const TRUST_PROXY = process.env.COOLDOWN_TRUST_PROXY === "1";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ipOf = (req: IncomingMessage) => {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!CLIENT_IP_HEADER || !(TRUST_PROXY || LOOPBACK.has(peer))) return visitorKey(peer);
  return visitorKey(String(req.headers[CLIENT_IP_HEADER] ?? "").split(",").at(-1)!.trim() || peer);
};
const ZONES = new Set([...Intl.supportedValuesOf("timeZone"), "UTC"]);
const canonicalZone = (tz: string) => {
  try {
    const zone = new Intl.DateTimeFormat("en-GB", { timeZone: tz }).resolvedOptions().timeZone;
    return ZONES.has(zone) ? zone : null;
  } catch {
    return null;
  }
};
const exampleBuilds: number[] = [];
const exampleBuildAllowed = () => {
  const now = Date.now() / 1000;
  while (exampleBuilds.length && now - exampleBuilds[0] > 3600) exampleBuilds.shift();
  if (exampleBuilds.length >= EXAMPLE_BUILDS_PER_HOUR) return false;
  exampleBuilds.push(now);
  return true;
};

function allowed(ip: string) {
  const now = Date.now() / 1000;
  if (asked.size > 5000) for (const [k, v] of asked) if (now - v[v.length - 1] > 3600) asked.delete(k);
  const recent = (asked.get(ip) ?? []).filter((t) => now - t < 3600);
  if (recent.length >= REPORTS_PER_IP_HOUR) return false;
  asked.set(ip, [...recent, now]);
  return true;
}

async function report(req: IncomingMessage, res: ServerResponse, url: URL) {
  const wallet = url.searchParams.get("wallet")?.trim() ?? "";
  let tz = canonicalZone(url.searchParams.get("tz") ?? "UTC");
  if (!BASE58.test(wallet)) return send(res, 400, { error: "That doesn't look like a Solana wallet address." });
  if (!tz) return send(res, 400, { error: "Unknown time zone." });
  const ip = ipOf(req);
  let key = "";
  let fresh = false;
  const look = () => {
    key = wallet + " " + tz;
    const cached = db.prepare("SELECT made_at FROM reports WHERE wallet = ? AND tz = ?").get(wallet, tz!) as { made_at: number } | undefined;
    fresh = !!cached && Date.now() / 1000 - cached.made_at < 3600;
  };
  look();
  if (!fresh && !running.has(key)) {
    if (wallet === EXAMPLE) {
      if (tz !== "UTC" && !(allowed(ip) && exampleBuildAllowed())) {
        tz = "UTC";
        look();
      }
    } else {
      if (!allowed(ip)) return send(res, 429, { error: "You've asked for several reports this hour. Try again later, or look at the example wallet." });
      if (cg.callsToday() >= DAILY_CALLS) return send(res, 503, { error: "Cooldown has used today's CoinGecko allowance. Try the example wallet, or come back tomorrow." });
    }
  }
  if (!fresh && !running.has(key) && running.size >= MAX_JOBS) return send(res, 503, { error: "Cooldown is busy building other reports. Try again in a minute." });
  let job = running.get(key);
  if (!job) {
    job = getReport(db, cg, wallet, tz).finally(() => running.delete(key));
    running.set(key, job);
  }
  try {
    send(res, 200, await job);
  } catch (e) {
    console.error(JSON.stringify({ t: new Date().toISOString(), msg: "report failed", wallet, error: String(e).slice(0, 300) }));
    send(res, 502, { error: "CoinGecko didn't answer in time. Try again in a minute." });
  }
}

const sameOrigin = (req: IncomingMessage) => {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
};

async function demoWallet(req: IncomingMessage, res: ServerResponse) {
  if (!sameOrigin(req)) return send(res, 403, { error: "Ask from the Cooldown page itself." });
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 1000) return send(res, 413, { error: "Too long." });
  }
  const address = (() => {
    try {
      return String(JSON.parse(body).address ?? "");
    } catch {
      return "";
    }
  })();
  if (!BASE58.test(address)) return send(res, 400, { error: "That doesn't look like a Solana address." });
  try {
    const result = await fundDemoWallet(db, address, ipOf(req));
    const messages: Record<string, string> = {
      limit: "This browser has made several demo wallets today. Use one of them, or connect Phantom on devnet.",
      empty: "The demo faucet is empty right now. Connect Phantom on devnet with your own test SOL instead.",
      busy: "Many demo wallets were made this hour. Try again in a little while, or connect Phantom on devnet.",
      pending: "This demo wallet is being funded. Give it a few seconds.",
    };
    if (result.status in messages) return send(res, 429, { error: messages[result.status] });
    send(res, 200, result);
  } catch (e) {
    console.error(JSON.stringify({ t: new Date().toISOString(), msg: "faucet failed", address, error: String(e).slice(0, 300) }));
    send(res, 502, { error: "Devnet didn't confirm the transfer. Try again in a minute." });
  }
}

async function handle(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname === "/api/config") return send(res, 200, { cluster: "devnet", rpc: RPC, program: PROGRAM, example: EXAMPLE });
  if (url.pathname === "/api/report" && req.method === "GET") return report(req, res, url);
  if (url.pathname === "/api/demo-wallet" && req.method === "POST") return demoWallet(req, res);
  if (url.pathname.startsWith("/api/")) return send(res, 404, { error: "Not found." });
  let path: string;
  try {
    path = normalize(decodeURIComponent(url.pathname));
  } catch {
    return void res.writeHead(400).end("bad request");
  }
  const file = join(site, path.endsWith("/") ? path + "index.html" : path);
  if (!file.startsWith(site)) return void res.writeHead(403).end();
  try {
    const body = await readFile(file);
    res.writeHead(200, { ...SECURITY_HEADERS, "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" }).end(body);
  } catch {
    res.writeHead(404).end("not found");
  }
}

createServer((req, res) =>
  handle(req, res).catch((e) => {
    console.error(JSON.stringify({ t: new Date().toISOString(), msg: "request failed", path: req.url?.slice(0, 200), error: String(e).slice(0, 300) }));
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }),
).listen(port, host, () => console.log("Cooldown on http://" + host + ":" + port));
