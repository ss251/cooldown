#!/bin/bash
# Localnet test run: starts solana-test-validator with the built program preloaded, funds the test wallet,
# runs the mocha suite through anchor, then stops the validator. It uses its own ports so that another
# local validator on the default 8899 doesn't collide with it.
set -uo pipefail
cd "$(dirname "$0")"
RPC=http://127.0.0.1:8999
LEDGER=$(mktemp -d)
WALLET=$(solana-keygen pubkey ../keys/deployer.json)
solana-test-validator --reset --quiet --ledger "$LEDGER" --rpc-port 8999 --faucet-port 9990 --gossip-port 8990 --dynamic-port-range 8300-8400 \
  --bpf-program 3Rju7ojXMav3KsgR2onpQxwooKBtjJcfh9iEJ938aahL target/deploy/cooldown.so &
VPID=$!
trap 'kill $VPID 2>/dev/null; wait $VPID 2>/dev/null; rm -rf "$LEDGER"' EXIT
for i in $(seq 1 90); do solana cluster-version -u $RPC >/dev/null 2>&1 && break; sleep 1; done
solana airdrop 100 "$WALLET" -u $RPC >/dev/null
anchor test --skip-local-validator --skip-deploy --skip-build --provider.cluster $RPC
