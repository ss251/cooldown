#!/bin/bash
# Localnet test run: starts solana-test-validator with the built program preloaded, funds the test wallet,
# runs the mocha suite through anchor, then stops the validator.
set -uo pipefail
cd "$(dirname "$0")"
LEDGER=$(mktemp -d)
WALLET=$(solana-keygen pubkey ../keys/deployer.json)
solana-test-validator --reset --quiet --ledger "$LEDGER" --rpc-port 8899 \
  --bpf-program 3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL target/deploy/cooldown.so &
VPID=$!
trap 'kill $VPID 2>/dev/null; wait $VPID 2>/dev/null; rm -rf "$LEDGER"' EXIT
for i in $(seq 1 60); do solana cluster-version -u localhost >/dev/null 2>&1 && break; sleep 1; done
solana airdrop 100 "$WALLET" -u localhost >/dev/null
anchor test --skip-local-validator --skip-deploy --skip-build
