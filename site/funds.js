export const FEE_RESERVE = 10_000_000;

const sol = (lamports) => (Number(lamports) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 3 });

export function fundsMessage({ lamports, need, kind, faucet = "" }) {
  if (lamports >= need) return null;
  const text =
    (kind === "demo" ? "This demo wallet" : "Your wallet") + " has " + sol(lamports) + " devnet SOL, and this step needs about " + sol(need) + " (the amount plus a small fee and the vault's rent)." + (faucet ? " " + faucet : "");
  const steps =
    kind === "demo"
      ? ["Press “Try again” in a little while: the demo faucet gives out a limited number of wallets an hour and a day.", "Or connect Phantom on devnet and use your own test SOL.", "Free devnet SOL: faucet.solana.com."]
      : ["Get free devnet SOL at faucet.solana.com, then try again.", "Make sure Phantom is set to devnet (Settings → Developer settings → Testnet mode)."];
  return { text, steps };
}
