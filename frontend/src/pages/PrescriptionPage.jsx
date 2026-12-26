import { useEffect, useState } from "react";
import { deployments, NETWORKS, PUBLIC_CHAIN_ID, readProvider } from "../lib/config.js";
import { getContracts, queryAll, readMany } from "../lib/contracts.js";
import { loadParticipants, makeNameOf } from "../lib/ledger.js";
import { toDate, units } from "../lib/format.js";
import { claimMatches, reportKeyOf, rxStatus } from "../lib/prescriptions.js";
import { Badge, Card } from "../components/ui.jsx";
import { PatientReports } from "../components/reports.jsx";

// What a patient sees when they scan their prescription: what was prescribed,
// exactly which batches they were given, and a clear warning if any of those
// batches has since been recalled. No wallet, no account, no name on file.
export default function PrescriptionPage({ rxId, code }) {
  const [r, setR] = useState({ loading: true });
  const deployment = deployments[PUBLIC_CHAIN_ID];

  useEffect(() => {
    if (!deployment) return setR({ error: "The contracts aren't deployed yet." });
    let live = true;
    setR({ loading: true });
    load(deployment, rxId, code)
      .then((x) => live && setR(x))
      .catch(() => live && setR({ error: "Couldn't reach the network. Try again in a moment." }));
    return () => {
      live = false;
    };
  }, [deployment, rxId, code]);

  return (
    <div className="mx-auto max-w-3xl space-y-6 px-4 py-10 sm:px-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Your prescription</h1>
        <p className="mt-1 text-slate-600">Read straight from the ledger. Nobody can change these records.</p>
      </div>
      {r.loading && <p className="text-sm text-slate-500">Checking the ledger…</p>}
      {r.error && <p className="text-sm text-rose-700">{r.error}</p>}
      {r.unsupported && <Notice tone="amber" title="Prescriptions aren't on this network yet" text="This deployment predates prescriptions." />}
      {r.notFound && <Notice tone="red" title="Not a real prescription" text={`There's no prescription #${rxId} on the ledger. Check with whoever gave you this code.`} />}
      {r.mismatch && <Notice tone="red" title="This code doesn't match" text={`Prescription #${rxId} exists, but this code isn't its patient copy. It may have been altered.`} />}
      {r.rx && <Report r={r} rxId={rxId} />}
      {r.rx && r.reports && <PatientReports prescriptions={r.prescriptions} fromBlock={r.from} reportKey={reportKeyOf(code)} fills={r.fills} />}
      <p className="text-xs text-slate-500">From {NETWORKS[PUBLIC_CHAIN_ID]?.name}.</p>
    </div>
  );
}

async function load(deployment, rxId, code) {
  const provider = readProvider();
  const { registry, inventory, prescriptions } = getContracts(deployment, provider);
  if (!prescriptions) return { unsupported: true };
  let rx;
  try {
    rx = await prescriptions.getPrescription(rxId);
  } catch (e) {
    if (e?.revert?.name === "PrescriptionNotFound") return { notFound: true };
    throw e;
  }
  if (!claimMatches(code, rx)) return { mismatch: true };

  const from = deployment.deployedBlock ?? 0;
  const [fills, participants] = await Promise.all([prescriptions.getFills(rxId), loadParticipants(registry, from)]);
  const batchIds = [...new Set([...fills].map((f) => f.batchId))];
  const recalled = await readMany(batchIds.map((id) => [inventory, "isRecalled", id]));
  const recalledIds = new Set(batchIds.filter((_, i) => recalled[i]).map(String));
  // The reason given for each recall, for the warning.
  const reasons = {};
  await Promise.all(
    [...recalledIds].map(async (id) => {
      const ev = (await queryAll(inventory, inventory.filters.BatchRecalled(BigInt(id)), from)).at(-1);
      if (ev) reasons[id] = ev.args.reason;
    })
  );
  return {
    rx: rx.toObject(),
    fills: [...fills].map((f) => ({ ...f.toObject(), recalled: recalledIds.has(String(f.batchId)) })),
    reasons,
    nameOf: makeNameOf(participants, deployment.contracts.SupplyChain),
    prescriptions,
    from,
    // Anonymous reports arrived in v4; older deployments don't offer them.
    reports: await prescriptions.reportLeafCount().then(() => true, () => false),
  };
}

function Report({ r, rxId }) {
  const { rx, fills, reasons, nameOf } = r;
  const status = rxStatus(rx);
  const hit = fills.filter((f) => f.recalled);
  return (
    <>
      {hit.length > 0 ? (
        <Notice
          tone="red"
          title="Some of your medicine has been recalled"
          text={`${[...new Set(hit.map((f) => `batch #${f.batchId}${reasons[String(f.batchId)] ? ` ("${reasons[String(f.batchId)]}")` : ""}`))].join(", ")}. Stop taking medicine from ${hit.length === 1 ? "that batch" : "those batches"} and contact your pharmacist or prescriber.`}
        />
      ) : fills.length > 0 ? (
        <Notice tone="green" title="No recalls on your medicine" text="None of the batches you were given has been recalled. This page updates if that ever changes." />
      ) : null}

      <Card title={`${rx.drugName} · prescription #${rxId}`} subtitle={`Prescribed by ${nameOf(rx.prescriber)}`}>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-3 text-sm sm:grid-cols-2">
          <Item label="Status" value={<Badge tone={status.tone}>{status.label}</Badge>} />
          <Item label="Dispensed" value={`${units(rx.dispensed)} of ${units(rx.quantity)} units`} />
          <Item label="Issued" value={toDate(rx.issuedAt)} />
          <Item label="Valid until" value={toDate(rx.expiresAt)} />
        </dl>
      </Card>

      <Card title="What you were given" subtitle="Each fill, with the exact batch it came from.">
        {fills.length === 0 ? (
          <p className="text-sm text-slate-500">Nothing dispensed yet.</p>
        ) : (
          <ul className="divide-y divide-slate-100 text-sm">
            {fills.map((f, i) => (
              <li key={i} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <span>
                  {units(f.quantity)} units from{" "}
                  <a className="text-teal-700 underline" href={`#/verify/${f.batchId}`}>
                    batch #{f.batchId.toString()}
                  </a>{" "}
                  {f.recalled && <Badge tone="red">Recalled</Badge>}
                </span>
                <span className="text-slate-500">
                  {nameOf(f.pharmacy)} · {toDate(f.timestamp)}
                </span>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </>
  );
}

function Notice({ tone, title, text }) {
  const style = {
    green: "border-emerald-200 bg-emerald-50 text-emerald-900",
    amber: "border-amber-200 bg-amber-50 text-amber-900",
    red: "border-rose-200 bg-rose-50 text-rose-900",
  }[tone];
  return (
    <div className={`rounded-xl border px-5 py-4 ${style}`} role="status">
      <p className="text-lg font-semibold">{title}</p>
      <p className="mt-1 text-sm">{text}</p>
    </div>
  );
}

function Item({ label, value }) {
  return (
    <div>
      <dt className="text-slate-500">{label}</dt>
      <dd className="mt-0.5 font-medium">{value}</dd>
    </div>
  );
}
