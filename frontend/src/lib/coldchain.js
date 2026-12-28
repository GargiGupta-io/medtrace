import { Wallet, id } from "ethers";
import { queryAll } from "./contracts.js";

// Cold-chain monitoring (contracts/ColdChain.sol). A real data logger signs
// its window summaries on the device; here the app can play one, with a key
// kept in this browser, so the flow can be tried without hardware.

export const SUMMARY_TYPES = {
  Summary: [
    { name: "batchId", type: "uint256" },
    { name: "windowStart", type: "uint64" },
    { name: "windowEnd", type: "uint64" },
    { name: "minCentiC", type: "int16" },
    { name: "maxCentiC", type: "int16" },
    { name: "count", type: "uint32" },
    { name: "readingsHash", type: "bytes32" },
  ],
};

export const toCentiC = (deg) => Math.round(Number(deg) * 100);
export const celsius = (centi) => `${(Number(centi) / 100).toFixed(1)} °C`;
export const rangeLabel = (r) => `${(Number(r.minCentiC) / 100).toFixed(0)}–${(Number(r.maxCentiC) / 100).toFixed(0)} °C`;

// Common storage conditions, as presets for the manufacturer.
export const PRESETS = [
  { label: "Refrigerated, 2–8 °C", min: 2, max: 8 },
  { label: "Frozen, −25 to −15 °C", min: -25, max: -15 },
  { label: "Below 25 °C", min: 0, max: 25 },
];

const storeKey = (owner, chainId) => `medtrace.sensor.${chainId}.${owner.toLowerCase()}`;

// This browser's simulated logger for an account, made on first use.
export function simulatedSensor(owner, chainId) {
  try {
    const saved = localStorage.getItem(storeKey(owner, chainId));
    if (saved) return new Wallet(saved);
    const w = Wallet.createRandom();
    localStorage.setItem(storeKey(owner, chainId), w.privateKey);
    return new Wallet(w.privateKey);
  } catch {
    return null; // storage blocked: no simulated logger in this window
  }
}

// What a logger does at the end of a window: summarise its readings, hash
// the raw log, and sign. `readings` are °C values taken through the window.
export async function signWindow(sensor, cold, batchId, readings, minutes = 60) {
  const end = Math.floor(Date.now() / 1000) - 30; // a little behind, for clock skew
  const centi = readings.map(toCentiC);
  const summary = {
    batchId: BigInt(batchId),
    windowStart: BigInt(end - minutes * 60),
    windowEnd: BigInt(end),
    minCentiC: Math.min(...centi),
    maxCentiC: Math.max(...centi),
    count: centi.length,
    readingsHash: id(JSON.stringify({ batchId: String(batchId), end, readings: centi })),
  };
  const { chainId } = await cold.runner.provider.getNetwork();
  const domain = { name: "MedTraceColdChain", version: "1", chainId, verifyingContract: await cold.getAddress() };
  return { summary, signature: await sensor.signTypedData(domain, SUMMARY_TYPES, summary) };
}

// Readings that drift around a target, with an optional spike: what a
// logger in a truck might see over an hour.
export function simulateReadings(target, spike = null, n = 12) {
  const out = [];
  for (let i = 0; i < n; i++) out.push(target + (Math.random() - 0.5) * 1.2);
  if (spike !== null) out[Math.floor(n / 2)] = spike;
  return out.map((t) => Math.round(t * 100) / 100);
}

// A batch's temperature record: its range, every window, and excursions.
export async function batchTemperatures(cold, batchId, fromBlock) {
  const [range, events, sensorsJoined] = await Promise.all([
    cold.rangeOf(batchId),
    queryAll(cold, cold.filters.ReadingRecorded(batchId), fromBlock),
    queryAll(cold, cold.filters.SensorRegistered(), fromBlock),
  ]);
  const sensors = Object.fromEntries(sensorsJoined.map((e) => [e.args.sensor.toLowerCase(), { owner: e.args.owner, label: e.args.label }]));
  const windows = events.map((e) => {
    const a = e.args;
    const outside = range.set && (a.minCentiC < range.minCentiC || a.maxCentiC > range.maxCentiC);
    return {
      sensor: a.sensor,
      ...sensors[a.sensor.toLowerCase()],
      windowStart: Number(a.windowStart),
      windowEnd: Number(a.windowEnd),
      minCentiC: Number(a.minCentiC),
      maxCentiC: Number(a.maxCentiC),
      count: Number(a.count),
      outside,
    };
  });
  return { range: range.set ? { minCentiC: Number(range.minCentiC), maxCentiC: Number(range.maxCentiC) } : null, windows };
}
