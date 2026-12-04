# Security review of the Cooldown vault program

This is a self-review of the vault program, made with Trail of Bits' skills on 2 December 2026 at commit 06a540a (`program/programs/cooldown/src/lib.rs`, 278 lines). It is not an independent audit; one follows before submission.

The program runs on Solana devnet as [`3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL`](https://explorer.solana.com/address/3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL?cluster=devnet).

## What the program promises

1. SOL or tokens in a vault leave only to the wallet that locked them.
2. They leave only once the unlock time has passed, or once the friend named on the vault has released it.
3. The owner can move the unlock time later, never earlier. Moving it later locks a released vault again.
4. The friend can release a vault early but can never take what is in it.
5. A lock holds more than zero, ends in the future and lasts at most 366 days. The friend must be a different wallet from the owner.
6. Only classic SPL tokens can be locked.

## How it was checked

| Skill | What it covered | Result |
| --- | --- | --- |
| entry-point-analyzer | The six instructions and who may call each | Table below |
| solana-vulnerability-scanner | Arbitrary CPI, PDA validation, signer checks, owner checks, sysvar spoofing, closing and reinitialising accounts | Nothing open |
| sharp-edges | Token extensions, a friend who is the owner, the clock, an address funded before its vault exists | Three fixed (below); the rest are under Limits |
| property-based-testing | A seeded random run of 50 actions by the owner, the friend and a stranger, comparing the chain with what the rules allow after each step | Passes; the seed is printed so a failure can be replayed |
| supply-chain-risk-auditor (cargo audit) | The 239 crates in Cargo.lock | One advisory for code the program doesn't compile, one unmaintained crate |

Clippy is clean. Trail of Bits' Solana lints for dylint were not run, because cargo-dylint isn't installed on the build machine.

### Entry points

| Instruction | Who signs | What the program checks | What changes |
| --- | --- | --- | --- |
| `lock_sol` | Owner | A new vault at `["vault", owner, vault_id]` | `amount` SOL moves into the vault |
| `lock_token` | Owner | A new vault; a classic SPL mint; the owner's token account for that mint; a new token account at `["tokens", vault]` that the vault owns | `amount` tokens move into the vault |
| `extend` | Owner | The vault, re-derived from its seeds and stored bump | A later unlock time; an early release is cleared |
| `release_early` | The named friend | The vault, re-derived; the signer must be the vault's friend | The vault is marked released |
| `withdraw_sol` | Owner | The vault, re-derived; it must hold SOL | The vault closes and every lamport goes to the owner |
| `withdraw_token` | Owner | The vault, re-derived; the mint must be the vault's; the vault's token account, re-derived; the owner's token account for that mint | The whole token balance goes to the owner, and both accounts close |

### The scanner's checks

- **Arbitrary CPI:** the program calls only the System program and SPL Token, both through `Program<>` account types that pin their ids.
- **PDA validation:** every instruction after a lock re-derives the vault from `["vault", owner, vault_id]` with its stored bump, and the token account from `["tokens", vault]`.
- **Signer checks:** the owner signs locks, extensions and withdrawals, and the friend signs releases.
- **Owner checks:** `Account<Vault>` checks that this program owns the vault and that its discriminator matches. `Account<Mint>` and `Account<TokenAccount>` check that SPL Token owns them, which also refuses Token-2022 accounts.
- **Sysvar spoofing:** the time comes from `Clock::get()`, a syscall, never from an account the caller passes in.
- **Closing and reinitialising:** withdrawals close accounts through Anchor's `close`. New vaults use `init`, which fails if the vault already exists. Lamports sent to a vault's address before the vault exists stay in it, and the owner gets them back on withdrawal.

## Findings and fixes

| # | Finding | Severity | Fix |
| --- | --- | --- | --- |
| CD-1 | Token-2022 mints could be locked. With transfer fees, transfer hooks or a permanent delegate, a vault could fail to return the full amount, or tokens could be moved out of it. | Medium | 23c8337 refused any token program but SPL Token. 06a540a replaced that hand-written check with the classic `Mint`, `TokenAccount` and `Program<Token>` types, so Anchor's own owner checks refuse Token-2022. A test locks a Token-2022 mint and expects the refusal. |
| CD-2 | The owner could name their own wallet as the friend, then release the lock at once. | Low | 23c8337 refuses it (`CosignerIsOwner`), and a test checks the refusal. |
| CD-3 | After a lock, instructions found the vault through `has_one` alone, without re-deriving its address. Anchor's owner and discriminator checks already kept out accounts from other programs, so this was defence in depth. | Informational | 23c8337 added the seeds and the stored bump to every instruction that takes a vault. It also made `extend` refuse an unlock time in the past. |

## Dependencies

- **RUSTSEC-2026-0620** (curve25519-dalek 4.1.3): scalar multiplication can give wrong results in the AVX-512 backend. The crate comes in through anchor-spl's Token-2022 interface, by way of solana-curve25519 and solana-zk-sdk. Both list it only for `cfg(not(target_os = "solana"))`, so it isn't compiled into the program that runs on chain. The fixed release, 5.1.0, needs those Solana crates to move first.
- **RUSTSEC-2025-0141** (bincode 1.3.3): the crate is unmaintained, and no fixed release exists. Solana's own crates use it.

## Trust and limits

- **The deployer's key can upgrade the program.** That key is 4aNiGbEN6g2J3dNhcSk1grhuJgMUSGdmTTHfbgCoAApC, and an upgrade could change what happens to vaults that already exist. Before any mainnet use, make the program immutable or move the authority to a multisig.
- **A second wallet gets around the lock.** The vault holds only what was put in it. It can't stop trading from another wallet, from an exchange or with money that wasn't locked.
- **The unlock time follows the validator clock,** which can run a little ahead of or behind real time.
- **Anyone can send extra SOL or tokens to a vault.** The owner receives them on withdrawal.

## How to repeat the checks

```sh
cd program
anchor build
bash run-tests.sh      # 16 tests, including two property tests, which print their seeds
cargo clippy
cargo audit
```

Replay a property-test failure with `COOLDOWN_SEED=<seed> bash run-tests.sh`.

## Web server fixes

The web server is not part of the program, but it holds the CoinGecko key and the devnet faucet. `npm test` starts it with a throwaway database, a dummy key and no CoinGecko allowance, and checks each fix below; each test fails on the code before its fix.

| # | Finding | Severity | Fix |
| --- | --- | --- | --- |
| L1 | The per-visitor limits on reports and demo wallets took the visitor's address from `cf-connecting-ip` or `x-forwarded-for`, which any client can set. Reached without a proxy that overwrites them, a visitor could claim a new address on every request and draw the faucet dry or spend the CoinGecko allowance. | Medium | The server now uses the connection's own address. It reads a forwarding header only when `COOLDOWN_CLIENT_IP_HEADER` names one and the connection comes from this machine, as it does through a tunnel such as cloudflared; set `COOLDOWN_CLIENT_IP_HEADER=cf-connecting-ip` there, since Cloudflare sets that header itself. Of a list such as `x-forwarded-for`, it takes the last address, the one the proxy added, because proxies append to whatever the client sent. |
| L2 | A path that is not valid percent-encoding, such as `/%`, made `decodeURIComponent` throw inside the async request handler. Node 24 ends the process on an unhandled rejection, so one request took the site down until systemd restarted it 5 s later, and a stream of them kept it down. | Medium | Such a path now gets 400. Every request also runs inside a catch that logs the error and answers 500, so a fault in one request can no longer end the process. |

## Added on 4 December 2026

- `tests/clock.ts` sets the clock in LiteSVM to the second and checks the unlock boundary exactly: a withdrawal at `unlock_at - 1` fails with `StillLocked` and leaves the balance untouched, one at `unlock_at` pays out and closes the vault, for SOL, tokens and extended locks, plus the 366-day limit to the second and a seeded run of 400 actions. Changing `>=` to `>` in `check_unlocked` makes four of its six tests fail.
- `npm run devnet-withdraw` repeats the boundary on devnet against the deployed program: an early withdrawal sent without preflight is refused on chain, and the on-time one lands in a block whose time is at or past the unlock time.
- The program source is unchanged since 06a540a. This section is still a self-review; the independent audit has not happened yet.
