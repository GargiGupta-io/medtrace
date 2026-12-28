import { queryAll, readMany } from "./contracts.js";
import { daysUntil } from "./format.js";

// The risk watch: which batches and participants a regulator should look at
// first. Scoring is plain rules over the public ledger, each worth some
// points and each with its reason in words, so every score can be checked by
// hand. The optional AI briefing (relayer/, Workers AI) only writes up these
// findings; it never adds a score or a subject of its own.

export const RULES = {
  excursion: { points: 25, cap: 50 },
  reaction: { points: 15, cap: 45 },
  rejected: { points: 10, cap: 30 },
  lapsed: { points: 5, cap: 15 },
  outstandingAfterRecall: { points: 30 },
  onHold: { points: 10 },
  nearExpiry: { points: 10 },
  // participants
  consignmentsRefused: { points: 10, cap: 30 },
  holdsRecalled: { points: 20, cap: 40 },
  loggerExcursions: { points: 10, cap: 30 },
  lapsedOnThem: { points: 5, cap: 15 },
};

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const add = (list, rule, count, text) => {
  if (!count) return;
  const r = RULES[rule];
  list.push({ rule, points: Math.min(r.points * count, r.cap ?? Infinity), text });
};
export const level = (score) => (score >= 50 ? "high" : score >= 25 ? "medium" : "low");

// Pure: facts in, ranked findings out. Facts come from loadFacts below (or a
// test). Only subjects with at least one reason are returned.
export function scoreLedger(facts) {
  const batches = facts.batches.map((b) => {
    const reasons = [];
    add(reasons, "excursion", b.excursions, `${plural(b.excursions, "temperature excursion")} logged`);
    add(reasons, "reaction", b.reactions, `${plural(b.reactions, "patient")} anonymously reported a reaction`);
    add(reasons, "rejected", b.rejected, `${plural(b.rejected, "consignment")} refused on arrival`);
    add(reasons, "lapsed", b.lapsed, `${plural(b.lapsed, "consignment")} never collected`);
    if (b.recalled && b.outstanding > 0) add(reasons, "outstandingAfterRecall", 1, `recalled, but ${b.outstanding.toLocaleString("en-IN")} units are still unaccounted for`);
    if (b.onHold) add(reasons, "onHold", 1, "on hold");
    if (!b.recalled && b.inNetwork > 0 && b.daysLeft > 0 && b.daysLeft <= 30) add(reasons, "nearExpiry", 1, `expires in ${plural(b.daysLeft, "day")} with ${b.inNetwork.toLocaleString("en-IN")} units still in the network`);
    const score = Math.min(100, reasons.reduce((s, r) => s + r.points, 0));
    return { kind: "batch", id: String(b.id), label: `${b.drugName} · batch #${b.id}`, score, level: level(score), reasons };
  });
  const participants = facts.participants.map((p) => {
    const reasons = [];
    add(reasons, "consignmentsRefused", p.refusedFromThem, `${plural(p.refusedFromThem, "consignment")} they sent was refused`);
    add(reasons, "holdsRecalled", p.recalledHeld, `still holds stock of ${plural(p.recalledHeld, "recalled batch", "recalled batches")}`);
    add(reasons, "loggerExcursions", p.loggerExcursions, `their data loggers recorded ${plural(p.loggerExcursions, "excursion")}`);
    add(reasons, "lapsedOnThem", p.lapsedToThem, `let ${plural(p.lapsedToThem, "consignment")} lapse uncollected`);
    const score = Math.min(100, reasons.reduce((s, r) => s + r.points, 0));
    return { kind: "participant", id: p.address, label: p.name, score, level: level(score), reasons };
  });
  const rank = (xs) => xs.filter((x) => x.reasons.length).sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  return { batches: rank(batches), participants: rank(participants) };
}

// Everything scoreLedger needs, read from the chain (mostly from the event
// index, so it's a handful of requests).
export async function loadFacts({ registry, supply, inventory, prescriptions, cold }, fromBlock, participants) {
  const count = Number(await registry.batchCount());
  const ids = Array.from({ length: count }, (_, i) => BigInt(i + 1));
  const [details, recalledFlags, heldFlags, rejected, lapsed, stock, excursions] = await Promise.all([
    readMany(ids.map((id) => [registry, "getBatchDetails", id])),
    readMany(ids.map((id) => [inventory, "isRecalled", id])),
    readMany(ids.map((id) => [inventory, "isQuarantined", id])),
    queryAll(supply, supply.filters.TransferRejected(), fromBlock),
    queryAll(supply, supply.filters.TransferLapsed(), fromBlock),
    queryAll(inventory, inventory.filters.StockUpdated(), fromBlock),
    cold ? queryAll(cold, cold.filters.ExcursionDetected(), fromBlock) : [],
  ]);
  const reactions = prescriptions?.reportCount ? await readMany(ids.map((id) => [prescriptions, "reportCount", id, 2])).catch(() => ids.map(() => 0n)) : ids.map(() => 0n);
  const progress = await readMany(ids.filter((_, i) => recalledFlags[i]).map((id) => [inventory, "getRecallProgress", id]));

  // Who holds what: holders seen in stock moves, then their current stock.
  const pairs = [...new Set(stock.map((e) => `${e.args.batchId}|${e.args.to.toLowerCase()}`))].map((k) => k.split("|"));
  const balances = await readMany(pairs.map(([b, a]) => [inventory, "getFacilityStock", a, BigInt(b)]));
  const held = pairs.map(([b, a], i) => ({ batchId: b, holder: a, units: Number(balances[i]) })).filter((h) => h.units > 0);

  const sensorOwners = {};
  if (cold && excursions.length) {
    const sensors = [...new Set(excursions.map((e) => e.args.sensor))];
    const infos = await readMany(sensors.map((s) => [cold, "sensorInfo", s]));
    sensors.forEach((s, i) => (sensorOwners[s.toLowerCase()] = infos[i].owner.toLowerCase()));
  }

  const by = (events, pick) => events.reduce((m, e) => m.set(pick(e), (m.get(pick(e)) ?? 0) + 1), new Map());
  const rejectedByBatch = by(rejected, (e) => String(e.args.batchId));
  const lapsedByBatch = by(lapsed, (e) => String(e.args.batchId));
  const excursionsByBatch = by(excursions, (e) => String(e.args.batchId));
  let p = 0;
  const batches = ids.map((id, i) => {
    const d = details[i];
    const key = String(id);
    const outstanding = recalledFlags[i] ? Number(progress[p++].outstanding) : 0;
    return {
      id: key,
      drugName: d.drugName,
      excursions: excursionsByBatch.get(key) ?? 0,
      reactions: Number(reactions[i]),
      rejected: rejectedByBatch.get(key) ?? 0,
      lapsed: lapsedByBatch.get(key) ?? 0,
      recalled: recalledFlags[i],
      outstanding,
      onHold: heldFlags[i],
      daysLeft: daysUntil(d.expiryDate),
      inNetwork: held.filter((h) => h.batchId === key).reduce((s, h) => s + h.units, 0),
    };
  });

  const recalledIds = new Set(batches.filter((b) => b.recalled).map((b) => b.id));
  const people = Object.values(participants).map((x) => {
    const a = x.address.toLowerCase();
    return {
      address: x.address,
      name: x.name,
      refusedFromThem: rejected.filter((e) => e.args.from.toLowerCase() === a).length,
      recalledHeld: new Set(held.filter((h) => h.holder === a && recalledIds.has(h.batchId)).map((h) => h.batchId)).size,
      loggerExcursions: excursions.filter((e) => sensorOwners[e.args.sensor.toLowerCase()] === a).length,
      lapsedToThem: lapsed.filter((e) => e.args.to.toLowerCase() === a).length,
    };
  });
  return { batches, participants: people };
}
