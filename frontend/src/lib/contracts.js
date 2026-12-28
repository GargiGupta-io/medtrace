import { Contract, Interface } from "ethers";
import IDrugRegistry from "../abi/IDrugRegistry.json";
import ISupplyChain from "../abi/ISupplyChain.json";
import IInventoryManager from "../abi/IInventoryManager.json";
import IPrescriptions from "../abi/IPrescriptions.json";
import IDocumentVault from "../abi/IDocumentVault.json";
import IColdChain from "../abi/IColdChain.json";

export const ABIS = { IDrugRegistry, ISupplyChain, IInventoryManager, IPrescriptions, IDocumentVault, IColdChain };

// One contract object per contract, talking through the interface ABIs.
export function getContracts(deployment, runner) {
  const c = deployment.contracts;
  return {
    registry: new Contract(c.DrugRegistry, IDrugRegistry, runner),
    supply: new Contract(c.SupplyChain, ISupplyChain, runner),
    inventory: new Contract(c.InventoryManager, IInventoryManager, runner),
    // Deployments from before prescriptions (v3) have none.
    prescriptions: c.Prescriptions ? new Contract(c.Prescriptions, IPrescriptions, runner) : null,
    // Encrypted documents arrived in v5.
    vault: c.DocumentVault ? new Contract(c.DocumentVault, IDocumentVault, runner) : null,
    cold: c.ColdChain ? new Contract(c.ColdChain, IColdChain, runner) : null,
  };
}

// Every custom error across all the contracts. A revert raised inside one
// contract can surface through a call to another, so decode against all.
// Errors with the same name and arguments are the same selector; skip repeats.
const errorSignature = (x) => `${x.name}(${x.inputs.map((i) => i.type).join(",")})`;
export const allErrors = new Interface([
  ...new Map(
    [IDrugRegistry, ISupplyChain, IInventoryManager, IPrescriptions, IDocumentVault, IColdChain]
      .flat()
      .filter((x) => x.type === "error")
      .map((x) => [errorSignature(x), x])
  ).values(),
]);

// Blocks this deep are treated as final and cached for good. Anything newer
// is re-read on every query, so a chain reorganisation can't leave a stale
// event in the cache.
const CONFIRMATIONS = 12;
const logCache = new Map();

// Reads every matching event from the deployment block onward. Public RPCs
// cap how many blocks one log query may span, so long ranges go in chunks.
// The first call reads the whole range; later calls with the same filter
// read only the blocks since, so a dashboard reloading on every block stays
// cheap however long the contracts have been live.
export async function queryAll(contract, filter, fromBlock = 0, chunk = 9000) {
  const provider = contract.runner.provider;
  const [latest, { chainId }, address, topics] = await Promise.all([
    provider.getBlockNumber(),
    provider.getNetwork(),
    contract.getAddress(),
    filter?.getTopicFilter ? filter.getTopicFilter() : filter,
  ]);
  const key = JSON.stringify([chainId.toString(), address, topics, fromBlock]);

  // cached.events holds every match from fromBlock to cached.through, all final.
  let cached = logCache.get(key);
  if (cached && latest < cached.through) cached = null; // a restarted local node
  cached ??= fromIndex(await eventIndex(chainId), contract, address, topics, fromBlock);

  const start = cached ? cached.through + 1 : fromBlock;
  const fresh = [];
  for (let s = start; s <= latest; s += chunk + 1) {
    fresh.push(...(await contract.queryFilter(filter, s, Math.min(s + chunk, latest))));
  }

  const through = Math.max(cached ? cached.through : fromBlock - 1, latest - CONFIRMATIONS);
  const settled = [...(cached?.events ?? []), ...fresh.filter((e) => e.blockNumber <= through)];
  logCache.set(key, { events: settled, through });
  return [...settled, ...fresh.filter((e) => e.blockNumber > through)];
}

// The event index (frontend/scripts/build-index.mjs): every final event the
// contracts have emitted, published with the site and refreshed hourly. Only
// the blocks after it are read from the RPC, which matters twice over: one
// request instead of dozens, and the free read RPC no longer keeps old logs.
const indexes = new Map();
function eventIndex(chainId) {
  const id = String(chainId);
  if (!indexes.has(id)) {
    indexes.set(
      id,
      fetch(`${import.meta.env.BASE_URL}index/${id}.json`)
        .then((r) => (r.ok ? r.json() : null))
        .then((ix) => (ix?.v === 1 && String(ix.chainId) === id ? ix : null))
        .catch(() => null) // no index (a local chain, or the dev server): read the chain
    );
  }
  return indexes.get(id);
}

const topicMatches = (want, got) => want == null || (Array.isArray(want) ? want.some((w) => w?.toLowerCase() === got) : want.toLowerCase() === got);

// The matching events from the index, shaped like queryFilter's results as
// far as the app uses them, or null when the index doesn't cover the query.
function fromIndex(ix, contract, address, topics, fromBlock) {
  const addr = address.toLowerCase();
  if (!ix || !ix.addresses.includes(addr) || fromBlock < ix.fromBlock || ix.through < fromBlock) return null;
  const events = [];
  for (const [a, blockNumber, transactionHash, index, data, ...logTopics] of ix.logs) {
    if (a !== addr || blockNumber < fromBlock) continue;
    if (!(topics ?? []).every((want, i) => topicMatches(want, logTopics[i]))) continue;
    const parsed = contract.interface.parseLog({ topics: logTopics, data });
    if (!parsed) continue;
    events.push({ address, blockNumber, transactionHash, index, data, topics: logTopics, args: parsed.args, eventName: parsed.name, fragment: parsed.fragment });
  }
  return { events, through: ix.through };
}

// Block timestamps never change once a block is final, so each is fetched once.
const blockTimes = new Map();
export async function blockTime(provider, blockNumber) {
  const { chainId } = await provider.getNetwork();
  const key = `${chainId}:${blockNumber}`;
  const indexed = (await eventIndex(chainId))?.times?.[blockNumber];
  if (indexed !== undefined) return indexed;
  if (!blockTimes.has(key)) blockTimes.set(key, provider.getBlock(blockNumber).then((b) => b.timestamp));
  try {
    return await blockTimes.get(key);
  } catch (e) {
    blockTimes.delete(key);
    throw e;
  }
}

// Multicall3 lives at the same address on Sepolia, mainnet and most other
// chains. It runs many read calls inside one eth_call, so a page of 200 reads
// costs one round trip instead of 200.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const multicallAbi = new Interface([
  "function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)",
]);
const multicallPresent = new WeakMap();
const MULTICALL_PAGE = 200;

function hasMulticall(provider) {
  if (!multicallPresent.has(provider)) {
    multicallPresent.set(
      provider,
      provider.getCode(MULTICALL3).then(
        (code) => code !== "0x",
        () => false
      )
    );
  }
  return multicallPresent.get(provider);
}

// Runs [contract, "method", ...args] reads and returns their results in order,
// shaped exactly as calling contract.method(...args) would return them. Uses
// Multicall3 where it exists (Sepolia); elsewhere (a local Hardhat node) it
// falls back to ordinary parallel calls. Fails as a whole if any read fails,
// like Promise.all.
export async function readMany(calls) {
  if (calls.length === 0) return [];
  const provider = calls[0][0].runner.provider;
  const direct = () => Promise.all(calls.map(([c, method, ...args]) => c[method](...args)));
  if (calls.length === 1 || !(await hasMulticall(provider))) return direct();

  const out = [];
  for (let i = 0; i < calls.length; i += MULTICALL_PAGE) {
    const page = calls.slice(i, i + MULTICALL_PAGE);
    const encoded = await Promise.all(
      page.map(async ([c, method, ...args]) => ({ target: await c.getAddress(), allowFailure: true, callData: c.interface.encodeFunctionData(method, args) }))
    );
    const data = await provider.call({ to: MULTICALL3, data: multicallAbi.encodeFunctionData("aggregate3", [encoded]) });
    const [results] = multicallAbi.decodeFunctionResult("aggregate3", data);
    results.forEach(([success, returnData], j) => {
      const [c, method] = page[j];
      if (!success) {
        // Re-run that one read directly, so the caller gets ethers' normal
        // error with the decoded revert reason.
        out.push(c[method](...page[j].slice(2)));
        return;
      }
      const decoded = c.interface.decodeFunctionResult(method, returnData);
      out.push(decoded.length === 1 ? decoded[0] : decoded);
    });
  }
  return Promise.all(out);
}
