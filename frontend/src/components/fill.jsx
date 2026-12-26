import { useCallback, useState } from "react";
import { useTx } from "../hooks/useTx.js";
import { toDate, units } from "../lib/format.js";
import { batchStatus } from "../lib/ledger.js";
import { claimMatches, rxFromText, rxStatus } from "../lib/prescriptions.js";
import { leafOf } from "../lib/zk.js";
import { isQuantity, quantityProblem } from "../lib/validate.js";
import { Badge, Button, Card, Field, Modal, TxStatus, inputClass } from "./ui.jsx";
import { QrScanner } from "./qr.jsx";
import { PackDispenseModal } from "./packs.jsx";

// Filling a prescription at the counter: scan the patient's code, check it
// against the chain, pick a matching batch from the shelf, dispense.
export function FillPrescription({ prescriptions, inventory, holdings, nameOf, onDone }) {
  const [scanning, setScanning] = useState(false);
  const [pasted, setPasted] = useState("");
  const [found, setFound] = useState(null); // { rxId, secret, rx } | { error }

  const lookUp = useCallback(
    async (text) => {
      const code = rxFromText(text);
      if (!code) return setFound({ error: "That isn't a prescription code." });
      try {
        const rx = await prescriptions.getPrescription(code.rxId);
        if (!claimMatches(code.code, rx)) return setFound({ error: `This code doesn't match prescription #${code.rxId}. It may have been altered.` });
        setFound({ ...code, rx: rx.toObject() });
      } catch (e) {
        setFound({ error: e?.revert?.name === "PrescriptionNotFound" ? `There's no prescription #${code.rxId}.` : "Couldn't read the prescription. Try again." });
      }
    },
    [prescriptions]
  );
  const onScan = useCallback(
    (text) => {
      setScanning(false);
      lookUp(text);
    },
    [lookUp]
  );
  const parseScan = useCallback((text) => (rxFromText(text) ? text : null), []);

  if (!prescriptions) return null;

  return (
    <Card title="Fill a prescription" subtitle="Scan the patient's prescription QR code. The chain checks it's genuine, open and for this medicine.">
      <div className="flex flex-wrap gap-2">
        <Button variant="secondary" onClick={() => setScanning(true)}>
          Scan prescription
        </Button>
        <input className={`${inputClass} min-w-0 flex-1`} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder="…or paste its link" aria-label="Prescription link" />
        <Button variant="secondary" disabled={!pasted.trim()} onClick={() => { lookUp(pasted); setPasted(""); }}>
          Look up
        </Button>
      </div>
      {found?.error && <p className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-sm text-rose-800">{found.error}</p>}
      {found?.rx && <FillDialog found={found} inventory={inventory} holdings={holdings} nameOf={nameOf} onClose={() => setFound(null)} onDone={onDone} />}
      {scanning && <QrScanner title="Scan the prescription" parse={parseScan} onResult={onScan} rejectMessage="That isn't a prescription code." onClose={() => setScanning(false)} />}
    </Card>
  );
}

function FillDialog({ found, inventory, holdings, nameOf, onClose, onDone }) {
  const { rxId, secret, key, rx } = found;
  const status = rxStatus(rx);
  // Only batches of exactly this medicine that can still be dispensed.
  const matching = holdings.filter((b) => b.drugName === rx.drugName && !batchStatus(b).frozen && b.stock > 0n);
  const [batchId, setBatchId] = useState(matching[0]?.id.toString() ?? "");
  const [quantity, setQuantity] = useState("");
  const [packing, setPacking] = useState(false);
  const tx = useTx(() => {
    onDone();
    setTimeout(onClose, 1200);
  });
  const batch = matching.find((b) => b.id.toString() === batchId);
  const max = batch ? (batch.stock < status.remaining ? batch.stock : status.remaining) : 0n;
  const problem = quantityProblem(quantity, max);

  return (
    <Modal title={`Prescription #${rxId} · ${rx.drugName}`} onClose={onClose}>
      <div className="space-y-4 text-sm">
        <p>
          <Badge tone={status.tone}>{status.label}</Badge>{" "}
          <span className="text-slate-600">
            {units(rx.dispensed)} of {units(rx.quantity)} units dispensed · from {nameOf(rx.prescriber)} · valid until {toDate(rx.expiresAt)}
          </span>
        </p>

        {!status.open ? (
          <p className="rounded-lg bg-rose-50 px-3 py-2 text-rose-800">This prescription can't be filled: it's {status.label.toLowerCase()}.</p>
        ) : matching.length === 0 ? (
          <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-900">You have no dispensable stock of {rx.drugName}.</p>
        ) : (
          <>
            <Field label="From batch" hint="Soonest expiry first.">
              <select className={inputClass} value={batchId} onChange={(e) => setBatchId(e.target.value)}>
                {matching.map((b) => (
                  <option key={b.id} value={b.id.toString()}>
                    #{b.id.toString()} · {units(b.stock)} on shelf · expires {toDate(b.expiryDate)}
                    {b.serials ? " · scan packs" : ""}
                  </option>
                ))}
              </select>
            </Field>
            {batch?.serials ? (
              <div className="flex justify-end">
                <Button onClick={() => setPacking(true)}>Scan packs to fill</Button>
              </div>
            ) : (
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!isQuantity(quantity, max)) return;
                  tx.run("Fill prescription", () => inventory.dispensePrescribed(batch.id, BigInt(quantity), rxId, secret, leafOf(key, batch.id)));
                }}
              >
                <Field label="Units" hint={problem ? <span className="text-rose-700">{problem}</span> : `Up to ${units(max)}: ${units(status.remaining)} left on the prescription.`}>
                  <input type="number" min="1" max={max.toString()} step="1" className={inputClass} value={quantity} onChange={(e) => setQuantity(e.target.value)} required autoFocus />
                </Field>
                <div className="flex justify-end gap-2">
                  <Button type="button" variant="secondary" onClick={() => setQuantity(max.toString())}>
                    All {units(max)}
                  </Button>
                  <Button type="submit" disabled={tx.busy || !isQuantity(quantity, max)}>
                    {tx.busy ? "Filling…" : "Fill"}
                  </Button>
                </div>
                <TxStatus state={tx.state} />
              </form>
            )}
          </>
        )}
      </div>
      {packing && batch && (
        <PackDispenseModal
          batch={batch}
          inventory={inventory}
          prescription={{ rxId, secret, remaining: status.remaining, reportLeaf: leafOf(key, batch.id) }}
          onClose={() => setPacking(false)}
          onDone={onDone}
        />
      )}
    </Modal>
  );
}
