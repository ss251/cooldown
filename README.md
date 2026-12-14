# Cooldown

Cooldown reads a Solana wallet's last 90 days of trades from the CoinGecko API and says, in plain numbers, what the wallet did after losses, at night and in brand-new pools. If you want a pause button, it locks SOL in a Solana vault that refuses to open before the time you chose.

Built for the CoinGecko "Long Tail" Solana hackathon, consumer track.

- **Live app:** <https://cooldown-production-6ed09bb2.up.railway.app/> (Railway, Solana devnet)
- **Source:** <https://github.com/ss251/cooldown>

## What it does

**1. The report (read-only, mainnet data).** Paste any Solana wallet address, or use your Phantom address. Cooldown reads the wallet's trades through CoinGecko, turns routed swaps into single buys and sells, follows each token from first buy to last sell, and writes a few statements such as:

> After closing a position at a loss, you bought again within 10 minutes 41 of 73 times (56%), a median 26 seconds later. After closing one at a gain, you did so 25 of 56 times (45%). Those quick buys were a median 0.6 times the size of the position you had just closed, and the positions they went into have lost $8,817 so far.

The statements describe trades. They never label the person or say why something happened. Each one links to example transactions on Solscan and tokens on GeckoTerminal.

| Statement | What it compares |
| --- | --- |
| Buying again right after a loss | How often a buy followed within 10 minutes of closing a losing position, against the same after a winning one, and what those positions made |
| Trading between midnight and 6 a.m. | Share of buys at night in your own time zone, and how those positions did against the rest of the day |
| Buying pools less than an hour old | Buys into pools under an hour old and how they ended |
| How long you held | Median holding time of losing and winning positions |
| Buy size after a losing streak | The next buy after two or more losing positions in a row, against your usual buy |
| What the price did after you sold | For the 20 largest positions, the token's price a day after the last sale |

**2. The vault (Solana devnet).** Lock SOL until a time you choose: 7:00 tomorrow, an hour, a day, two minutes (to watch it open) or any time up to a year. Until then the program refuses every withdrawal. You can name a friend whose wallet can release the vault early; the friend can release it but never take it. The owner can make a lock longer but never shorter.

A second wallet gets around this. Cooldown only holds what you put in the vault; it can't stop you trading from another wallet, an exchange or money you didn't lock. The app says so next to the lock button.

Judges don't need a wallet: "Use a demo wallet" makes a devnet key in the browser and tops it up with 0.05 test SOL from the app's faucet. Phantom works too, switched to devnet.

## Screenshots

| The report | A withdrawal refused before the unlock time | The withdrawal at the unlock time |
| --- | --- | --- |
| ![The report for the example wallet](docs/report.jpg) | ![The program refuses an early withdrawal](docs/refused.jpg) | ![The vault pays out once it opens](docs/withdrawn.jpg) |

## How CoinGecko API is used

Every number in the report comes from CoinGecko's API, read on the server with the key in `.env.local`. The page credits CoinGecko and GeckoTerminal next to the report.


| Endpoint | Used for |
| --- | --- |
| `/onchain/networks/solana/wallets/{wallet}/trades` | 90 days of swaps, read in three windows of at most 30 days with cursor pages of 300 |
| `/onchain/networks/solana/pools/multi/{pools}` | When each pool was created, to find buys into pools less than an hour old |
| `/onchain/networks/solana/tokens/{token}/ohlcv/hour` | The token's price a day after each of the 20 largest exits |
| `/onchain/wallets/{wallet}/pnl` | CoinGecko's all-time realized and unrealized figures, shown as context |
| `/onchain/wallets/{wallet}/balances` | What the wallet holds now, shown as context |
| `/onchain/networks/solana/tokens/multi/{tokens}` | Token symbols for the examples |

A report costs 8 to 47 calls depending on how much the wallet trades, and is cached for an hour per wallet and time zone. The server caps reports per visitor and calls per day, and keeps the API key on the server.

## How the report counts

- A transaction CoinGecko lists as several rows (one per pool hop) is merged and netted per token. Tokens the route passed through cancel out, and a leftover of up to 5% of a middle token (a pool fee on routes through pump.fun pools paired with other tokens) is treated as part of the route.
- A swap from SOL, USDC, USDT or USD1 into a token is a buy, and the reverse is a sell. A token-for-token swap counts as a sell and a buy of equal value.
- Left out: transactions with any row CoinGecko marks anomalous, swaps between SOL and stablecoins, and transactions that aren't a plain buy or sell.
- A position runs from the first buy of a token until less than 1% of it is left. Gains and losses use the average price paid. Sells of tokens bought before the window are left out, because their cost isn't in the window.
- Wallets that trade more than 3,600 times in 30 days are only partly read, and the report says so.

## How Solana is used

The report reads Solana mainnet trades through CoinGecko, and its examples link to each transaction on Solscan and each token on GeckoTerminal. The lock is a Solana program on devnet: the browser builds and signs `lock_sol`, `extend`, `release_early` and `withdraw_sol` transactions with a demo key or Phantom, and the program, not the app, decides whether a withdrawal may happen.

### The vault program

Program `3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL` on devnet ([Solscan](https://solscan.io/account/3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL?cluster=devnet)), written with Anchor 1.2.2.

| Instruction | Who signs | What it does |
| --- | --- | --- |
| `lock_sol(vault_id, amount, unlock_at, friend?)` | owner | Moves SOL into a new vault account at `["vault", owner, vault_id]` |
| `lock_token(...)` | owner | Same for a classic SPL token, held in `["tokens", vault]` |
| `extend(unlock_at)` | owner | Moves the unlock time later, never earlier, and locks a released vault again |
| `release_early()` | the named friend | Lets the owner withdraw before the unlock time |
| `withdraw_sol()` / `withdraw_token()` | owner | Returns everything once the chain's clock reaches the unlock time or the friend released it, and closes the accounts |

The unlock time is checked against the chain's clock (`Clock::get()`), so a vault opens at the first block whose time is at or past it, and the app counts down by that clock rather than the browser's. Locks last at most 366 days. The owner can't name their own wallet as the friend. Token-2022 mints are refused, because transfer fees, transfer hooks and permanent delegates can strand or move locked tokens.

[SECURITY.md](SECURITY.md) is the self-review made with Trail of Bits' Solana skills, including the properties the tests check.

## Run it

Requirements: Node 24, a CoinGecko API key on a plan that includes the wallet endpoints (Analyst or above), and for the program Rust, the Solana CLI and Anchor 1.2.2.

```sh
npm install
cp .env.example .env.local                        # add your COINGECKO_API_KEY; never committed
solana-keygen new -o keys/faucet.json             # devnet faucet for demo wallets; fund it with devnet SOL
cp node_modules/@solana/web3.js/lib/index.iife.min.js site/vendor/solana-web3.min.js
set -a; . ./.env.local; set +a
npm run site                                      # http://127.0.0.1:8788
npm run report -- <wallet> [time zone]            # the report as JSON in the terminal
npm test                                          # server checks: per-visitor limits and malformed paths
```

The program and its tests:

```sh
cd program
anchor build
bash run-tests.sh                 # 16 tests: starts a local validator, runs the suite, stops it
npm run devnet-withdraw -- 40     # on devnet: lock for 40 s, be refused on chain, withdraw on time
```

`tests/clock.ts` runs the built program in LiteSVM with the clock set to the second, so it checks that a vault refuses a withdrawal at one second before its unlock time and pays out at the unlock time itself, for SOL, tokens and extended locks, plus a seeded random run of 400 actions. `tests/cooldown.ts` runs the same rules against a local validator.

The app-level check drives the site in headless Chrome the way a judge would: a demo wallet locks 0.01 SOL for two minutes, Withdraw shows the program's refusal, "Send it anyway" is rejected on chain, and Withdraw succeeds once the vault opens. It reads each transaction back from devnet and compares its block time with the unlock time.

```sh
node scripts/app-withdraw-check.mjs http://127.0.0.1:8788/ app-check   # needs google-chrome; screenshots go to app-check/
```

## Hosting

The live app runs from `Dockerfile` and `railway.json` on Railway, with a volume at `/data` for the SQLite cache and per-visitor limits. Its settings are the variables in `.env.example`: `COINGECKO_API_KEY`, `COOLDOWN_FAUCET_KEY` (the devnet faucet key as JSON text), `COOLDOWN_CLIENT_IP_HEADER=x-real-ip` and `COOLDOWN_TRUST_PROXY=1`. The last two make the per-visitor limits use the address Railway's proxy reports; leave them unset anywhere a client can reach the server directly.

## Limits

- A second wallet gets around the lock.
- The report is only as complete as CoinGecko's wallet trades: routed swaps are merged, anomalous trades are left out, and positions opened before the 90-day window aren't counted.
- The vault runs on devnet with test SOL. Its upgrade authority is the deployer's key, so before any mainnet use the program should be made immutable or put under a multisig (see SECURITY.md).

Powered by [CoinGecko API](https://www.coingecko.com/en/api/). On-chain data provided by GeckoTerminal.
