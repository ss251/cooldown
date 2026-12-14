import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "./db.ts";
import { CoinGecko } from "./cg.ts";
import { getReport } from "./analyze.ts";
import { fundDemoWallet, RPC } from "./faucet.ts";

const site = fileURLToPath(new URL("../site/", import.meta.url));
const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const port = Number(process.env.PORT ?? 8788);
const host = process.env.HOST ?? "127.0.0.1";
const PROGRAM = "3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL";
const EXAMPLE = process.env.COOLDOWN_EXAMPLE ?? "9qpEqYfVpAbUdWAuj9b9UahhZ6kHeFRyMbJECZEyvwst";
const REPORTS_PER_IP_HOUR = Number(process.env.COOLDOWN_REPORTS_PER_IP ?? 6);
const DAILY_CALLS = Number(process.env.COOLDOWN_DAILY_CALLS ?? 3000);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

const db = openDb();
const cg = new CoinGecko(db);
const running = new Map<string, Promise<unknown>>();
const asked = new Map<string, number[]>();

const send = (res: ServerResponse, status: number, body: unknown) =>
  void res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }).end(JSON.stringify(body));
const CLIENT_IP_HEADER = process.env.COOLDOWN_CLIENT_IP_HEADER?.toLowerCase();
const TRUST_PROXY = process.env.COOLDOWN_TRUST_PROXY === "1";
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const ipOf = (req: IncomingMessage) => {
  const peer = req.socket.remoteAddress ?? "unknown";
  if (!CLIENT_IP_HEADER || !(TRUST_PROXY || LOOPBACK.has(peer))) return peer;
  return String(req.headers[CLIENT_IP_HEADER] ?? "").split(",").at(-1)!.trim() || peer;
};
const validZone = (tz: string) => {
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
};

function allowed(ip: string) {
  const now = Date.now() / 1000;
  const recent = (asked.get(ip) ?? []).filter((t) => now - t < 3600);
  if (recent.length >= REPORTS_PER_IP_HOUR) return false;
  asked.set(ip, [...recent, now]);
  return true;
}

async function report(req: IncomingMessage, res: ServerResponse, url: URL) {
  const wallet = url.searchParams.get("wallet")?.trim() ?? "";
  const tz = url.searchParams.get("tz") ?? "UTC";
  if (!BASE58.test(wallet)) return send(res, 400, { error: "That doesn't look like a Solana wallet address." });
  if (!validZone(tz)) return send(res, 400, { error: "Unknown time zone." });
  const key = wallet + " " + tz;
  const cached = db.prepare("SELECT made_at FROM reports WHERE wallet = ? AND tz = ?").get(wallet, tz) as { made_at: number } | undefined;
  const fresh = cached && Date.now() / 1000 - cached.made_at < 3600;
  if (!fresh && !running.has(key) && wallet !== EXAMPLE) {
    if (!allowed(ipOf(req))) return send(res, 429, { error: "You've asked for several reports this hour. Try again later, or look at the example wallet." });
    if (cg.callsToday() >= DAILY_CALLS) return send(res, 503, { error: "Cooldown has used today's CoinGecko allowance. Try the example wallet, or come back tomorrow." });
  }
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

async function demoWallet(req: IncomingMessage, res: ServerResponse) {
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
    res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" }).end(body);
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
