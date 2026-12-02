import { openDb } from "./db.ts";
import { CoinGecko } from "./cg.ts";
import { getReport } from "./analyze.ts";

const [wallet, tz = "UTC"] = process.argv.slice(2);
if (!wallet) throw new Error("usage: node src/cli.ts <wallet> [time zone]");
const db = openDb();
const cg = new CoinGecko(db);
const before = cg.callsToday();
const report = await getReport(db, cg, wallet, tz);
console.log(JSON.stringify({ calls: cg.callsToday() - before, ...report }, null, 1));
