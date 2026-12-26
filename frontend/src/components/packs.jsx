import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import { useTx } from "../hooks/useTx.js";
import { units } from "../lib/format.js";
import { forgetKey, saveKey, savedKey, uploadSerialList } from "../lib/ipfs.js";
import { commitmentOf, generatePacks, isSecret, loadSerialList, packFromText, packUrl } from "../lib/serials.js";
import { Button, Field, Modal, TxStatus, inputClass } from "./ui.jsx";
import { QrScanner } from "./qr.jsx";

// Per-pack codes. The manufacturer issues one secret code per pack; the
// pharmacy scans each pack as it hands it over, which uses the code up; a
// patient scanning a copy of a used code is told it's already been dispensed.

// Up to this many packs get a printable sheet of QR codes in the browser.
// Larger runs go to label-printing software through the CSV.
const PRINT_SHEET_LIMIT = 300;
// Generating and hashing is fast, but the browser has to hold every code.
export const MAX_PACKS = 20000;

function download(name, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const codesCsv = (batch, secrets) => ["pack,batch,link", ...secrets.map((s, i) => `${i + 1},${batch.id},${packUrl(batch.id, s)}`)].join("\n");

async function openPrintSheet(batch, secrets) {
  const images = await Promise.all(secrets.map((s) => QRCode.toDataURL(packUrl(batch.id, s), { width: 220, margin: 1 })));
  const cells = images.map((src, i) => `<figure><img src="${src}" alt=""><figcaption>#${batch.id} · pack ${i + 1}</figcaption></figure>`).join("");
  const html = `<!doctype html><meta charset="utf-8"><title>Pack codes · batch ${batch.id}</title>
<style>body{font:12px system-ui;margin:12mm}h1{font-size:14px}main{display:grid;grid-template-columns:repeat(5,1fr);gap:6mm}
figure{margin:0;text-align:center;break-inside:avoid}img{width:100%}figcaption{margin-top:2px;color:#334155}</style>
<h1>${batch.drugName.replace(/[<&]/g, "")} · batch #${batch.id} · ${secrets.length} pack codes. Keep this sheet secure until the codes are on the packs.</h1>
<main>${cells}</main>`;
  const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  window.open(url, "_blank", "noopener");
}

// Issue codes for a batch: generate, save them, publish the public list, register the root.
export function SerialiseModal({ batch, inventory, onClose, onDone }) {
  const max = Number(batch.quantity) > MAX_PACKS ? MAX_PACKS : Number(batch.quantity);
  const [count, setCount] = useState(String(max));
  const [packs, setPacks] = useState(null);
  const [saved, setSaved] = useState(false);
  const [key, setKey] = useState(savedKey);
  const [upload, setUpload] = useState({ status: "idle" });
  const tx = useTx(() => {
    onDone();
    setTimeout(onClose, 1500);
  });
  const n = Number(count);
  const countOk = /^\d+$/.test(count) && n >= 1 && n <= max;

  const generate = () => {
    setPacks(generatePacks(batch.id, n));
    setSaved(false);
  };

  const register = async () => {
    setUpload({ status: "uploading" });
    let cid;
    try {
      cid = await uploadSerialList(batch.id, packs.commitments, key.trim());
      saveKey(key.trim());
      setUpload({ status: "idle", cid });
    } catch (e) {
      return setUpload({ status: "error", message: e.message });
    }
    tx.run("Register pack codes", () => inventory.registerSerials(batch.id, packs.root, BigInt(packs.secrets.length), cid));
  };

  if (batch.serials) {
    return <WithdrawCodes batch={batch} inventory={inventory} onClose={onClose} onDone={onDone} />;
  }

  return (
    <Modal title={`Pack codes · batch #${batch.id} · ${batch.drugName}`} onClose={onClose}>
      <div className="space-y-4 text-sm">
        <p className="text-slate-600">
          Gives every pack its own secret QR code. When a pharmacy hands a pack over it scans the code, which uses it up, so a copied code is caught the next time anyone scans it. Must be done before any of the batch is dispensed.
        </p>

        {!packs ? (
          <>
            <Field label="Number of packs" hint={countOk ? `At most ${units(max)}: one per unit produced.` : <span className="text-rose-700">A whole number from 1 to {units(max)}.</span>}>
              <input type="number" min="1" max={max} step="1" className={inputClass} value={count} onChange={(e) => setCount(e.target.value)} />
            </Field>
            <div className="flex justify-end">
              <Button disabled={!countOk} onClick={generate}>
                Generate codes
              </Button>
            </div>
          </>
        ) : (
          <>
            <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
              <p className="font-medium">Save the codes first. They exist only in this browser tab.</p>
              <p className="mt-1">
                The chain stores only their fingerprints, so lost codes can't be recovered. If they're lost before printing, you can withdraw them and issue new ones, as long as none has been used.
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  download(`medtrace-batch-${batch.id}-pack-codes.csv`, codesCsv(batch, packs.secrets), "text/csv");
                  setSaved(true);
                }}
              >
                Download {units(packs.secrets.length)} codes (CSV)
              </Button>
              {packs.secrets.length <= PRINT_SHEET_LIMIT && (
                <Button variant="secondary" onClick={() => openPrintSheet(batch, packs.secrets)}>
                  Open printable sheet
                </Button>
              )}
            </div>

            <Field label="Your Pinata key (JWT)" hint="Publishes the public list of fingerprints (no codes) to IPFS. Saved only in this browser.">
              {savedKey() ? (
                <p className="text-xs text-slate-500">
                  Using the key saved in this browser.{" "}
                  <button type="button" className="underline" onClick={() => { forgetKey(); setKey(""); }}>
                    Forget it
                  </button>
                </p>
              ) : (
                <input type="password" className={inputClass} value={key} onChange={(e) => setKey(e.target.value)} placeholder="eyJhbGciOi…" autoComplete="off" aria-label="Pinata key" />
              )}
            </Field>
            {upload.status === "error" && <p className="rounded-lg bg-rose-50 px-3 py-2 text-rose-800">{upload.message}</p>}

            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setPacks(null)} disabled={tx.busy || upload.status === "uploading"}>
                Start over
              </Button>
              <Button disabled={!saved || !key.trim() || tx.busy || upload.status === "uploading"} onClick={register} title={saved ? undefined : "Download the codes first"}>
                {upload.status === "uploading" ? "Publishing list…" : tx.busy ? "Registering…" : "Register on chain"}
              </Button>
            </div>
            <TxStatus state={tx.state} />
          </>
        )}
      </div>
    </Modal>
  );
}

function WithdrawCodes({ batch, inventory, onClose, onDone }) {
  const tx = useTx(() => {
    onDone();
    setTimeout(onClose, 900);
  });
  const s = batch.serials;
  return (
    <Modal title={`Pack codes · batch #${batch.id} · ${batch.drugName}`} onClose={onClose}>
      <div className="space-y-4 text-sm">
        <p className="text-slate-600">
          {units(s.count)} packs have codes; {units(s.used)} dispensed so far. Pharmacies must scan each pack to dispense this batch.
        </p>
        {s.used === 0n ? (
          <>
            <p className="text-slate-600">Lost the code file before printing? Withdraw these codes and the batch dispenses by quantity again, or you can issue a fresh set.</p>
            <div className="flex justify-end">
              <Button variant="danger" disabled={tx.busy} onClick={() => tx.run("Withdraw pack codes", () => inventory.withdrawSerials(batch.id))}>
                {tx.busy ? "Withdrawing…" : "Withdraw codes"}
              </Button>
            </div>
          </>
        ) : (
          <p className="text-slate-500">Codes that have been used can't be withdrawn.</p>
        )}
        <TxStatus state={tx.state} />
      </div>
    </Modal>
  );
}

// The pharmacy counter: scan or paste each pack's code, then dispense them in
// one go. With `prescription` ({ rxId, secret, remaining }), the packs are
// dispensed against that prescription and can't exceed what's left on it.
export function PackDispenseModal({ batch, inventory, prescription, onClose, onDone }) {
  const [tree, setTree] = useState({ loading: true });
  const [packs, setPacks] = useState([]); // { secret, commitment, problem? }
  const [scanning, setScanning] = useState(false);
  const [pasted, setPasted] = useState("");
  const tx = useTx(() => {
    setPacks([]);
    onDone();
  });

  useEffect(() => {
    let live = true;
    loadSerialList(batch.id, batch.serials)
      .then((t) => live && setTree({ tree: t }))
      .catch((e) => live && setTree({ error: e.message }));
    return () => {
      live = false;
    };
  }, [batch.id, batch.serials]);

  // Checks one code against the list and the chain before it joins the basket.
  const add = useCallback(
    async (text) => {
      const p = packFromText(text) ?? (isSecret(text.trim()) ? { batchId: batch.id, secret: text.trim().toLowerCase() } : null);
      if (!p) return;
      const commitment = commitmentOf(p.secret);
      let problem = null;
      if (p.batchId !== batch.id) problem = `This pack is from batch #${p.batchId}, not #${batch.id}.`;
      else if (!tree.tree?.has(commitment)) problem = "Not one of this batch's packs. Likely counterfeit: set it aside and report it.";
      else {
        const use = await inventory.getSerialUse(batch.id, commitment);
        if (!/^0x0+$/.test(use.pharmacy)) problem = "Already dispensed before. One of the two packs is a copy: set this one aside and report it.";
      }
      setPacks((list) => (list.some((x) => x.commitment === commitment) ? list : [...list, { secret: p.secret, commitment, problem }]));
    },
    [batch.id, tree.tree, inventory]
  );

  const onScan = useCallback((value) => add(value), [add]);
  const parseScan = useCallback((text) => (packFromText(text) ? text : null), []);

  const good = packs.filter((p) => !p.problem);
  const overStock = BigInt(good.length) > batch.stock;
  const overRx = prescription && BigInt(good.length) > prescription.remaining;
  const dispense = () => {
    const secrets = good.map((p) => p.secret);
    const proofs = good.map((p) => tree.tree.proof(p.commitment));
    tx.run(`Dispense ${good.length} pack${good.length === 1 ? "" : "s"}`, () =>
      prescription
        ? inventory.dispenseSerialisedPrescribed(batch.id, secrets, proofs, prescription.rxId, prescription.secret, prescription.reportLeaf)
        : inventory.dispenseSerialised(batch.id, secrets, proofs)
    );
  };

  return (
    <Modal title={`Dispense by pack · ${batch.drugName}`} onClose={onClose}>
      <div className="space-y-4 text-sm">
        <p className="text-slate-600">
          Batch #{batch.id.toString()} has a code on every pack. Scan each pack you're handing over. {units(batch.stock)} on your shelf.
          {prescription && ` Filling prescription #${prescription.rxId}: ${units(prescription.remaining)} units left on it.`}
        </p>
        {tree.loading && <p className="text-slate-500">Loading this batch's pack list…</p>}
        {tree.error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-rose-800">{tree.error}</p>}

        {tree.tree && (
          <>
            <div className="flex flex-wrap gap-2">
              <Button variant="secondary" onClick={() => setScanning(true)}>
                Scan packs
              </Button>
            </div>
            <Field label="Or paste pack codes" hint="One per line: the link from the pack's QR code.">
              <textarea className={`${inputClass} h-20 font-mono text-xs`} value={pasted} onChange={(e) => setPasted(e.target.value)} />
            </Field>
            <div className="flex justify-end">
              <Button
                size="sm"
                variant="secondary"
                disabled={!pasted.trim()}
                onClick={async () => {
                  for (const line of pasted.split(/\s+/).filter(Boolean)) await add(line);
                  setPasted("");
                }}
              >
                Add pasted codes
              </Button>
            </div>

            {packs.length > 0 && (
              <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                {packs.map((p, i) => (
                  <li key={p.commitment} className="flex items-start justify-between gap-3 px-3 py-2">
                    <span>
                      <span className="font-mono text-xs">pack {i + 1} · {p.commitment.slice(0, 10)}…</span>
                      {p.problem && <span className="block text-xs text-rose-700">{p.problem}</span>}
                    </span>
                    <button className="text-xs text-slate-500 underline" onClick={() => setPacks((l) => l.filter((x) => x !== p))}>
                      Remove
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {overStock && <p className="text-rose-700">That's more packs than you hold.</p>}
            {overRx && <p className="text-rose-700">The prescription has only {units(prescription.remaining)} units left.</p>}

            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={onClose}>
                Close
              </Button>
              <Button disabled={tx.busy || good.length === 0 || overStock || overRx} onClick={dispense}>
                {tx.busy ? "Dispensing…" : `Dispense ${good.length} pack${good.length === 1 ? "" : "s"}`}
              </Button>
            </div>
            <TxStatus state={tx.state} />
          </>
        )}
      </div>
      {scanning && (
        <QrScanner continuous title="Scan each pack" parse={parseScan} onResult={onScan} rejectMessage="That isn't a pack code." onClose={() => setScanning(false)}>
          <p className="mt-2 text-sm text-slate-600">{packs.length} scanned so far.</p>
        </QrScanner>
      )}
    </Modal>
  );
}
