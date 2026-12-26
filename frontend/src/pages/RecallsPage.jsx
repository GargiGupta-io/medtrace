import { useEffect, useMemo, useState } from "react";
import { deployments, NETWORKS, PUBLIC_CHAIN_ID, readProvider } from "../lib/config.js";
import { blockTime, getContracts, queryAll, readMany } from "../lib/contracts.js";
import { isQuarantined, loadParticipants, makeNameOf } from "../lib/ledger.js";
import { toDate, units } from "../lib/format.js";
import { Badge, Card, inputClass } from "../components/ui.jsx";
import { ReportCounts } from "../components/reports.jsx";

// The public recall bulletin: every recall and every batch currently on hold,
// newest first, for anyone. No wallet. Each notice says how many units are
// still unaccounted for, so a recall's progress is public too.
export default function RecallsPage() {
  const [r, setR] = useState({ loading: true });
  const [query, setQuery] = useState("");
  const deployment = deployments[PUBLIC_CHAIN_ID];

  useEffect(() => {
    if (!deployment) return setR({ error: "The contracts aren't deployed yet." });
    let live = true;
    load(deployment)
      .then((x) => live && setR(x))
      .catch(() => live && setR({ error: "Couldn't reach the network. Try again in a moment." }));
    return () => {
      live = false;
    };
  }, [deployment]);

  const match = useMemo(() => {
    const q = query.trim().toLowerCase().replace(/^#/, "");
    return (n) => !q || n.batchId.toString() === q || n.drugName.toLowerCase().includes(q) || n.maker.toLowerCase().includes(q);
  }, [query]);

  const recalls = (r.recalls ?? []).filter(match);
  const holds = (r.holds ?? []).filter(match);

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-10 sm:px-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Recall bulletin</h1>
        <p className="mt-1 text-slate-600">Every medicine recalled or put on hold on the network, straight from the ledger. If you have one of these, don't use it: ask your pharmacist.</p>
      </div>
      <input className={inputClass} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search by medicine, manufacturer or batch number" aria-label="Search recalls" />

      {r.loading && <p className="text-sm text-slate-500">Reading the ledger…</p>}
      {r.error && <p className="text-sm text-rose-700">{r.error}</p>}

      {r.holds && (
        <Card title="On hold now" subtitle="Being investigated. Not recalled yet, but don't use them until the hold is lifted.">
          {holds.length === 0 ? <p className="text-sm text-slate-500">{query ? "No holds match." : "Nothing is on hold."}</p> : <Notices items={holds} tone="amber" label="On hold" />}
        </Card>
      )}
      {r.recalls && (
        <Card title="Recalls" subtitle="Final. Recalled medicine can't be sold, moved or dispensed anywhere on the network.">
          {recalls.length === 0 ? <p className="text-sm text-slate-500">{query ? "No recalls match." : "No recalls so far."}</p> : <Notices items={recalls} tone="red" label="Recalled" prescriptions={r.prescriptions} />}
        </Card>
      )}

      <p className="text-xs text-slate-500">Read directly from {NETWORKS[PUBLIC_CHAIN_ID]?.name}. Notices can't be edited or removed after the fact.</p>
    </div>
  );
}

function Notices({ items, tone, label, prescriptions }) {
  return (
    <ul className="divide-y divide-slate-100">
      {items.map((n) => (
        <li key={`${label}-${n.batchId}`} className="space-y-1 py-3 text-sm">
          <p className="font-medium">
            {n.drugName} · <a className="text-teal-700 underline" href={`#/verify/${n.batchId}`}>batch #{n.batchId.toString()}</a> <Badge tone={tone}>{label}</Badge>
          </p>
          <p className="text-slate-600">"{n.reason}"</p>
          <p className="text-xs text-slate-500">
            Made by {n.maker} · {label.toLowerCase()} by {n.by} on {toDate(n.timestamp)} · expires {toDate(n.expiryDate)}
          </p>
          {n.progress && (
            <p className={`text-xs ${n.progress.outstanding === 0n ? "text-emerald-700" : "text-slate-600"}`}>
              {n.progress.outstanding === 0n
                ? "Every unit is accounted for."
                : `${units(n.progress.outstanding)} of ${units(n.progress.produced)} units still out there · ${units(n.progress.destroyed)} destroyed · ${units(n.progress.dispensed)} dispensed before the notice`}
            </p>
          )}
          {prescriptions && <ReportCounts prescriptions={prescriptions} batchId={n.batchId} />}
        </li>
      ))}
    </ul>
  );
}

async function load(deployment) {
  const provider = readProvider();
  const { registry, inventory, prescriptions } = getContracts(deployment, provider);
  const from = deployment.deployedBlock ?? 0;
  const [participants, recallEvents, holdEvents] = await Promise.all([
    loadParticipants(registry, from),
    queryAll(inventory, inventory.filters.BatchRecalled(), from),
    queryAll(inventory, inventory.filters.BatchQuarantined(), from),
  ]);
  const nameOf = makeNameOf(participants, deployment.contracts.SupplyChain);

  // Only the latest hold per batch, and only if the batch is on hold right now.
  const latestHold = new Map(holdEvents.map((e) => [e.args.batchId.toString(), e]));
  const ids = [...new Set([...recallEvents.map((e) => e.args.batchId), ...holdEvents.map((e) => e.args.batchId)])];
  const details = await readMany(ids.map((id) => [registry, "getBatchDetails", id]));
  const byId = Object.fromEntries(ids.map((id, i) => [id.toString(), details[i]]));
  // Recall progress arrived in v2; older deployments just don't show it.
  const progress = await readMany(ids.map((id) => [inventory, "getRecallProgress", id])).catch(() => ids.map(() => null));
  const progressById = Object.fromEntries(ids.map((id, i) => [id.toString(), progress[i]]));

  const notice = async (e, withProgress) => {
    const id = e.args.batchId.toString();
    const b = byId[id];
    return {
      batchId: e.args.batchId,
      drugName: b.drugName,
      maker: nameOf(b.manufacturer),
      expiryDate: b.expiryDate,
      reason: e.args.reason,
      by: nameOf(e.args.issuedBy),
      timestamp: await blockTime(provider, e.blockNumber),
      progress: withProgress ? progressById[id] : null,
    };
  };

  const recalls = await Promise.all(recallEvents.map((e) => notice(e, true)));
  const holds = await Promise.all(
    [...latestHold.values()].filter((e) => isQuarantined(byId[e.args.batchId.toString()])).map((e) => notice(e, false))
  );
  const newest = (a, b) => b.timestamp - a.timestamp;
  return { recalls: recalls.sort(newest), holds: holds.sort(newest), prescriptions };
}
