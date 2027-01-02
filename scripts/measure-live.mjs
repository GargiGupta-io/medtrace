// Measured live, read-only (it fetches receipts, blocks, prices and pages,
// and sends nothing):
//   - the demo's real transactions on Ethereum Sepolia and Base Sepolia: gas
//     used per function, as a check on docs/measurements/measurements.json, and the
//     block interval;
//   - what each measured action would cost on the mainnets, from today's gas
//     price on Ethereum and on Base, plus Base's fee for posting the
//     transaction's data to Ethereum. Testnet gas is close to free, so
//     testnet fees say nothing about real cost;
//   - how quickly the public site, its event index and the relayer answer.
//
//   npm run measure && npm run measure:live
//
// Writes docs/measurements/live.json. Prices move, so a rerun gives different costs.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Interface, JsonRpcProvider, formatEther, formatUnits } from "ethers";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://gargigupta-io.github.io/medtrace/";
const RELAYER = "https://medtrace-relayer.medtrace-relayer.workers.dev";
const MAINNET = { ethereum: "https://ethereum-rpc.publicnode.com", base: "https://base-rpc.publicnode.com" };
const BASE_GAS_ORACLE = "0x420000000000000000000000000000000000000F"; // OP Stack predeploy
const TX_ENVELOPE_BYTES = 68; // nonce, gas, fees, to, signature around the calldata
const CHAINS = [
  { key: "sepolia", name: "Ethereum Sepolia", chainId: 11155111, rpc: "https://sepolia.gateway.tenderly.co" },
  { key: "baseSepolia", name: "Base Sepolia (layer 2)", chainId: 84532, rpc: "https://base-sepolia-rpc.publicnode.com" },
];

// Every contract's ABI, to name each transaction's function.
const abis = fs
  .readdirSync(path.join(root, "frontend", "src", "abi"))
  .flatMap((f) => {
    const j = JSON.parse(fs.readFileSync(path.join(root, "frontend", "src", "abi", f), "utf8"));
    return Array.isArray(j) ? j : (j.abi ?? []);
  });
const iface = new Interface(abis.filter((x) => x.type === "function"));
const fnName = (tx) => {
  if (!tx.to) return "deploy";
  try {
    const data = tx.data;
    return iface.parseTransaction({ data }).name;
  } catch {
    return "unknown";
  }
};

const median = (xs) => {
  const s = [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return s[Math.floor(s.length / 2)];
};

async function timed(fn) {
  const t = performance.now();
  const value = await fn();
  return { ms: Math.round(performance.now() - t), value };
}

async function chain(c) {
  const provider = new JsonRpcProvider(c.rpc, c.chainId, { staticNetwork: true });
  const index = await (await fetch(`${SITE}index/${c.chainId}.json`)).json();
  const hashes = [...new Set(index.logs.map((l) => l[2]))];

  const txs = [];
  for (const hash of hashes) {
    const [tx, receipt] = await Promise.all([provider.getTransaction(hash), provider.send("eth_getTransactionReceipt", [hash])]);
    const gasUsed = BigInt(receipt.gasUsed);
    const price = BigInt(receipt.effectiveGasPrice);
    const l1Fee = receipt.l1Fee ? BigInt(receipt.l1Fee) : 0n; // OP Stack: the share paid to post data to Ethereum
    txs.push({ hash, block: Number(receipt.blockNumber), fn: fnName(tx), gasUsed, price, l1Fee, fee: gasUsed * price + l1Fee });
  }

  // Block interval over the last 1,000 blocks.
  const tip = await provider.getBlockNumber();
  const [a, b] = await Promise.all([provider.getBlock(tip - 1000), provider.getBlock(tip)]);
  provider.destroy();

  const byFn = {};
  for (const t of txs) (byFn[t.fn] ??= []).push(t);
  const actions = Object.fromEntries(
    Object.entries(byFn).map(([fn, list]) => [
      fn,
      {
        count: list.length,
        medianGas: Number(median(list.map((t) => t.gasUsed))),
        medianFeeEth: formatEther(median(list.map((t) => t.fee))),
        medianL1FeeEth: formatEther(median(list.map((t) => t.l1Fee))),
      },
    ]),
  );
  const totalFee = txs.reduce((s, t) => s + t.fee, 0n);
  return {
    name: c.name,
    chainId: c.chainId,
    transactions: txs.length,
    testnetGasPriceGwei: formatUnits(median(txs.map((t) => t.price)), "gwei"),
    testnetFeesPaidEth: formatEther(totalFee),
    blockIntervalSeconds: Number(((b.timestamp - a.timestamp) / 1000).toFixed(2)),
    indexBytes: JSON.stringify(index).length,
    actions,
  };
}

async function site() {
  const page = await timed(() => fetch(SITE).then((r) => r.text()));
  const scripts = [...page.value.matchAll(/(?:src|href)="([^"]+\.(?:js|css))"/g)].map((m) => new URL(m[1], SITE).href);
  let bytes = page.value.length;
  for (const s of scripts) bytes += (await (await fetch(s)).arrayBuffer()).byteLength;
  const index = await timed(() => fetch(`${SITE}index/11155111.json?fresh=${Date.now()}`).then((r) => r.arrayBuffer()));
  const health = [];
  for (let i = 0; i < 5; i++) health.push((await timed(() => fetch(`${RELAYER}/health`).then((r) => r.json()))).ms);
  return {
    htmlMs: page.ms,
    appBytesUncompressed: bytes,
    assets: scripts.length,
    indexFetchMs: index.ms,
    relayerHealthMedianMs: median(health),
  };
}

// Each measured action priced at today's mainnet rates.
async function mainnetCosts() {
  const measured = JSON.parse(fs.readFileSync(path.join(root, "docs", "measurements", "measurements.json"), "utf8"));
  const eth = new JsonRpcProvider(MAINNET.ethereum, 1, { staticNetwork: true });
  const base = new JsonRpcProvider(MAINNET.base, 8453, { staticNetwork: true });
  const oracle = new Interface(["function getL1FeeUpperBound(uint256) view returns (uint256)"]);
  const [ethPrice, basePrice] = [BigInt(await eth.send("eth_gasPrice", [])), BigInt(await base.send("eth_gasPrice", []))];
  const l1Fee = async (bytes) =>
    BigInt(await base.call({ to: BASE_GAS_ORACLE, data: oracle.encodeFunctionData("getL1FeeUpperBound", [bytes + TX_ENVELOPE_BYTES]) }));
  const usd = Number((await (await fetch("https://api.coinbase.com/v2/prices/ETH-USD/spot")).json()).data.amount);
  const rows = [];
  for (const a of measured.actions) {
    const ethFee = BigInt(a.gas) * ethPrice;
    const baseL1 = await l1Fee(a.calldataBytes);
    const baseFee = BigInt(a.gas) * basePrice + baseL1;
    const toUsd = (wei) => Number((Number(formatEther(wei)) * usd).toFixed(5));
    rows.push({ ...a, ethereumUsd: toUsd(ethFee), baseUsd: toUsd(baseFee), baseL1ShareUsd: toUsd(baseL1) });
  }
  eth.destroy();
  base.destroy();
  return {
    ethUsd: usd,
    ethereumGasPriceGwei: formatUnits(ethPrice, "gwei"),
    baseGasPriceGwei: formatUnits(basePrice, "gwei"),
    note: "Base's data fee uses the oracle's upper bound, so Base figures err high",
    actions: rows,
  };
}

const out = { measuredAt: new Date().toISOString(), chains: {}, mainnetCosts: null, site: null };
for (const c of CHAINS) out.chains[c.key] = await chain(c);
out.mainnetCosts = await mainnetCosts();
out.site = await site();
fs.writeFileSync(path.join(root, "docs", "measurements", "live.json"), JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out, null, 2));
process.exit(0);
