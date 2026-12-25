import { useRef, useState } from "react";
import { usePrescriberLedger } from "../hooks/useLedger.js";
import { useTx } from "../hooks/useTx.js";
import { toDate, units } from "../lib/format.js";
import { isQuantity, quantityProblem } from "../lib/validate.js";
import { newClaim, recallSecret, rememberSecret, rxStatus, rxUrl } from "../lib/prescriptions.js";
import { Badge, Button, Card, Field, Modal, Stat, TxStatus, inputClass } from "../components/ui.jsx";
import { LinkQr } from "../components/qr.jsx";

const DAY = 86400;
const MAX_DAYS = 365;

// A doctor or other licensed prescriber. Writes prescriptions and hands the
// patient a QR code; never touches stock.
export default function PrescriberDashboard({ wallet, profile }) {
  const ledger = usePrescriberLedger(wallet);
  const [showing, setShowing] = useState(null); // { rxId, secret, drugName }
  const rx = wallet.contracts.prescriptions;

  if (!rx) {
    return (
      <div className="mx-auto max-w-2xl px-4 py-16 sm:px-6">
        <Card title="Prescriptions aren't on this network yet">
          <p className="text-slate-600">This deployment predates prescriptions. They'll be available once the contracts are redeployed.</p>
        </Card>
      </div>
    );
  }

  const open = ledger.prescriptions.filter((p) => rxStatus(p).open).length;

  return (
    <div className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
      <div>
        <p className="text-sm font-medium text-teal-700">Prescriber</p>
        <h1 className="text-2xl font-semibold tracking-tight">{profile.name}</h1>
        <p className="text-sm text-slate-500">Licence {profile.licenceId}</p>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-3">
        <Stat label="Prescriptions written" value={ledger.prescriptions.length} />
        <Stat label="Still open" value={open} hint="Active or partly dispensed" />
        <Stat label="Units dispensed against them" value={units(ledger.prescriptions.reduce((s, p) => s + p.dispensed, 0n))} />
      </div>

      {ledger.error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">Couldn't load the ledger: {ledger.error}</p>}

      <div className="grid items-start gap-6 lg:grid-cols-[2fr_3fr]">
        <WritePrescription rx={rx} drugs={ledger.drugs} chainId={wallet.chainId} onIssued={(r) => { ledger.reload(); setShowing(r); }} />
        <Card title="Your prescriptions" subtitle="Live from the chain. Patients' names are never stored.">
          {ledger.loading ? (
            <p className="text-sm text-slate-500">Loading…</p>
          ) : ledger.prescriptions.length === 0 ? (
            <p className="text-sm text-slate-500">None yet.</p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {ledger.prescriptions.map((p) => (
                <PrescriptionRow key={p.id} p={p} rx={rx} chainId={wallet.chainId} onShow={setShowing} onDone={ledger.reload} />
              ))}
            </ul>
          )}
        </Card>
      </div>

      {showing && <PatientCopy {...showing} onClose={() => setShowing(null)} />}
    </div>
  );
}

function WritePrescription({ rx, drugs, chainId, onIssued }) {
  const [drugName, setDrugName] = useState("");
  const [quantity, setQuantity] = useState("");
  const [days, setDays] = useState("30");
  // A ref, not state: the confirmation callback runs long after the render
  // that sent the transaction, and must see this claim, not an older one.
  const claim = useRef(null);
  const tx = useTx((receipt) => {
    const ev = receipt.logs.map((l) => rx.interface.parseLog(l)).find((e) => e?.name === "PrescriptionIssued");
    if (!ev) return;
    rememberSecret(chainId, ev.args.rxId, claim.current.secret);
    onIssued({ rxId: ev.args.rxId, secret: claim.current.secret, drugName: ev.args.drugName });
    setQuantity("");
  });

  const daysOk = /^\d+$/.test(days) && Number(days) >= 1 && Number(days) <= MAX_DAYS;
  const ready = drugs.includes(drugName) && isQuantity(quantity) && daysOk;

  const submit = (e) => {
    e.preventDefault();
    if (!ready) return;
    const c = newClaim();
    claim.current = c;
    const expiresAt = BigInt(Math.floor(Date.now() / 1000) + Number(days) * DAY);
    tx.run("Issue prescription", () => rx.issuePrescription(drugName, BigInt(quantity), expiresAt, c.hash));
  };

  return (
    <Card title="Write a prescription" subtitle="The patient gets a QR code. Only someone holding it can have it filled.">
      <form onSubmit={submit} className="space-y-4">
        <Field label="Medicine" hint={drugs.length ? "As registered by its manufacturer, so pharmacies can match it to a batch." : "No medicines are registered on the network yet."}>
          <select className={inputClass} value={drugName} onChange={(e) => setDrugName(e.target.value)} required>
            <option value="">Choose a medicine…</option>
            {drugs.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Units" hint={quantityProblem(quantity) && <span className="text-rose-700">{quantityProblem(quantity)}</span>}>
          <input type="number" min="1" step="1" className={inputClass} value={quantity} onChange={(e) => setQuantity(e.target.value)} placeholder="20" required />
        </Field>
        <Field label="Valid for (days)" hint={daysOk ? `Until ${toDate(Math.floor(Date.now() / 1000) + Number(days) * DAY)}.` : <span className="text-rose-700">1 to {MAX_DAYS} days.</span>}>
          <input type="number" min="1" max={MAX_DAYS} step="1" className={inputClass} value={days} onChange={(e) => setDays(e.target.value)} required />
        </Field>
        <Button type="submit" className="w-full" disabled={tx.busy || !ready}>
          {tx.busy ? "Issuing…" : "Issue prescription"}
        </Button>
        <TxStatus state={tx.state} />
      </form>
    </Card>
  );
}

function PrescriptionRow({ p, rx, chainId, onShow, onDone }) {
  const status = rxStatus(p);
  const secret = recallSecret(chainId, p.id);
  const tx = useTx(onDone);
  return (
    <li className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
      <div>
        <p className="font-medium">
          #{p.id.toString()} · {p.drugName} <Badge tone={status.tone}>{status.label}</Badge>
        </p>
        <p className="text-xs text-slate-500">
          {units(p.dispensed)} of {units(p.quantity)} units dispensed · issued {toDate(p.issuedAt)} · expires {toDate(p.expiresAt)}
        </p>
        <TxStatus state={tx.state} />
      </div>
      <div className="flex gap-1.5">
        {secret && (
          <Button size="sm" variant="secondary" onClick={() => onShow({ rxId: p.id, secret, drugName: p.drugName })}>
            Patient QR
          </Button>
        )}
        {!p.cancelled && status.remaining > 0n && (
          <Button size="sm" variant="secondary" disabled={tx.busy} onClick={() => tx.run(`Cancel #${p.id}`, () => rx.cancelPrescription(p.id))}>
            Cancel
          </Button>
        )}
      </div>
    </li>
  );
}

// The patient's copy. Print it or show it on screen for them to photograph.
function PatientCopy({ rxId, secret, drugName, onClose }) {
  const url = rxUrl(rxId, secret);
  return (
    <Modal title={`Prescription #${rxId} · ${drugName}`} onClose={onClose}>
      <LinkQr url={url} size={220} filename={`medtrace-prescription-${rxId}.png`} alt={`QR code for prescription #${rxId}`} />
      <p className="mt-4 text-sm text-slate-600">
        Give this to the patient. The pharmacy scans it to dispense, and the patient can scan it any time to see exactly which batches they were given, and whether any has been recalled.
      </p>
      <p className="mt-2 text-xs text-slate-500">This browser keeps a copy so you can reprint it. Anyone with the code can have the prescription filled, so treat it like the paper prescription itself.</p>
    </Modal>
  );
}
