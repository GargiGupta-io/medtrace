// Builds the event index the site loads instead of scanning the chain.
//
//   node scripts/build-index.mjs            (from frontend/)
//
// For every deployment in ../deployments with a public RPC, reads every log
// the contracts have emitted, plus the timestamp of each block that has one,
// and writes public/index/<chainId>.json. The site loads that file first and
// then asks the RPC only for blocks after it, so a page that used to make
// dozens of log queries makes one or two.
//
// CI runs this on every push to main and once an hour. With INDEX_BASE set
// (the live site's URL), it starts from the published index and only reads
// the blocks since, so each run stays small however long the contracts live.
//
// Only final blocks go in: a block 12 or more below the tip can't be
// reorganised away, so the index never holds an event that later vanishes.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JsonRpcProvider } from "ethers";

const here = path.dirname(fileURLToPath(import.meta.url));
const deploymentsDir = path.join(here, "..", "..", "deployments");
const outDir = path.join(here, "..", "public", "index");
const CONFIRMATIONS = 12;
const VERSION = 1;

// Archive endpoints: free, no key, and they keep old logs. The site's own
// read RPC (publicnode) drops logs older than a few thousand blocks, which is
// why the site needs this index at all. Tenderly's keyless gateway allows
// 1,400 blocks per log query.
const RPC = {
  11155111: { url: process.env.SEPOLIA_ARCHIVE_RPC || "https://sepolia.gateway.tenderly.co", chunk: 1399 },
  // On Base Sepolia, publicnode keeps old logs and allows 10,000 blocks a query.
  84532: { url: process.env.BASE_SEPOLIA_ARCHIVE_RPC || "https://base-sepolia-rpc.publicnode.com", chunk: 9999 },
};

async function previous(chainId, addresses, fromBlock) {
  const base = process.env.INDEX_BASE;
  if (!base) return null;
  try {
    const res = await fetch(new URL(`index/${chainId}.json`, base.endsWith("/") ? base : `${base}/`));
    if (!res.ok) return null;
    const prev = await res.json();
    // A redeploy changes the addresses; start again from scratch.
    const same = prev.v === VERSION && prev.fromBlock === fromBlock && prev.addresses.join() === addresses.join();
    return same ? prev : null;
  } catch {
    return null;
  }
}

async function build(m) {
  const chainId = m.chainId;
  const provider = new JsonRpcProvider(RPC[chainId].url, chainId, { staticNetwork: true });
  const addresses = Object.values(m.contracts).map((a) => a.toLowerCase()).sort();
  const fromBlock = m.deployedBlock;
  const through = (await provider.getBlockNumber()) - CONFIRMATIONS;

  const prev = await previous(chainId, addresses, fromBlock);
  const logs = prev ? [...prev.logs] : [];
  const times = prev ? { ...prev.times } : {};
  const start = prev ? prev.through + 1 : fromBlock;

  for (let s = start; s <= through; s += RPC[chainId].chunk + 1) {
    const found = await provider.getLogs({ address: addresses, fromBlock: s, toBlock: Math.min(s + RPC[chainId].chunk, through) });
    for (const l of found) logs.push([l.address.toLowerCase(), l.blockNumber, l.transactionHash, l.index, l.data, ...l.topics]);
  }

  const missing = [...new Set(logs.map((l) => l[1]))].filter((b) => !(b in times));
  for (let i = 0; i < missing.length; i += 20) {
    const blocks = await Promise.all(missing.slice(i, i + 20).map((b) => provider.getBlock(b)));
    blocks.forEach((b) => (times[b.number] = b.timestamp));
  }

  const index = { v: VERSION, chainId, fromBlock, through, addresses, logs, times };
  fs.writeFileSync(path.join(outDir, `${chainId}.json`), JSON.stringify(index));
  console.log(`${m.network}: ${logs.length} events through block ${through}${prev ? ` (${through - prev.through} new blocks)` : ""}`);
}

fs.mkdirSync(outDir, { recursive: true });
for (const file of fs.readdirSync(deploymentsDir).filter((f) => f.endsWith(".json"))) {
  const m = JSON.parse(fs.readFileSync(path.join(deploymentsDir, file), "utf8"));
  if (!m?.contracts || !RPC[m.chainId] || typeof m.deployedBlock !== "number") continue;
  try {
    await build(m);
  } catch (e) {
    // The site still works without an index, only slower, so don't fail the build.
    console.error(`${m.network}: no index (${e.shortMessage ?? e.message})`);
  }
}
