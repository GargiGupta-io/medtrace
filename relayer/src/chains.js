// The deployments the relayer serves, bundled from the repo's manifests, and
// a read RPC for each. A chain's RPC can be overridden with an RPC_<chainId>
// variable or secret (a keyed RPC is a secret: put it with wrangler secret).
import sepolia from "../../deployments/sepolia.json" with { type: "json" };
import baseSepolia from "../../deployments/baseSepolia.json" with { type: "json" };

const DEFAULT_RPC = {
  11155111: "https://ethereum-sepolia-rpc.publicnode.com",
  84532: "https://base-sepolia-rpc.publicnode.com",
};

export function bundledChains(env) {
  const out = {};
  for (const m of [sepolia, baseSepolia]) {
    const rpc = env[`RPC_${m.chainId}`] || DEFAULT_RPC[m.chainId];
    if (rpc) out[m.chainId] = { deployment: m, rpc };
  }
  return out;
}
