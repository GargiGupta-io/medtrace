import { useEffect, useRef, useState } from "react";
import { useTx } from "../hooks/useTx.js";
import { readMany } from "../lib/contracts.js";
import { units } from "../lib/format.js";
import { KIND, decodeReport, encodeReport, kindLabel, loadLeaves, nullifierOf, proveReport, submitReport } from "../lib/zk.js";
import { Badge, Button, Card, Modal, TxStatus, inputClass } from "./ui.jsx";
import { relayReport, relayerHealth } from "../lib/relay.js";
import { txLink } from "../lib/config.js";

// How many patients have anonymously reported on a batch. Optional: older
// deployments have no reports, and the line just doesn't show.
export function ReportCounts({ prescriptions, batchId, refreshKey }) {
  const [counts, setCounts] = useState(null);
  useEffect(() => {
    if (!prescriptions) return;
    let live = true;
    readMany([
      [prescriptions, "reportCount", batchId, KIND.RECEIVED],
      [prescriptions, "reportCount", batchId, KIND.REACTION],
    ])
      .then(([received, reaction]) => live && setCounts({ received, reaction }))
      .catch(() => live && setCounts(null));
    return () => {
      live = false;
    };
  }, [prescriptions, batchId, refreshKey]);
  if (!counts || (counts.received === 0n && counts.reaction === 0n)) return null;
  const people = (n) => `${units(n)} patient${n === 1n ? "" : "s"}`;
  return (
    <p className="text-xs text-slate-600">
      Anonymous reports: {people(counts.received)} confirmed they were given it · {people(counts.reaction)} reported a reaction
    </p>
  );
}

// The patient's side: prove "I was given this batch" without saying who they
// are, then hand the report to the regulator. The proof is built here, in
// this browser; the report key never leaves it.
export function PatientReports({ prescriptions, fromBlock, reportKey, fills }) {
  const batches = [...new Map(fills.map((f) => [String(f.batchId), f])).values()].sort((a, b) => Number(b.recalled) - Number(a.recalled));
  const [filed, setFiled] = useState({}); // "batchId:kind" -> true
  const [busy, setBusy] = useState(null);
  const [report, setReport] = useState(null); // { text, batchId, kind } | { error }
  const leaves = useRef(null);

  const ids = batches.map((f) => String(f.batchId)).join(",");
  useEffect(() => {
    let live = true;
    const pairs = batches.flatMap((f) => [KIND.RECEIVED, KIND.REACTION].map((k) => [f.batchId, k]));
    readMany(pairs.map(([id, k]) => [prescriptions, "isNullifierUsed", nullifierOf(reportKey, id, k)]))
      .then((used) => live && setFiled(Object.fromEntries(pairs.map(([id, k], i) => [`${id}:${k}`, used[i]]))))
      .catch(() => {});
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prescriptions, reportKey, ids]);

  const make = async (batchId, kind) => {
    setBusy(`${batchId}:${kind}`);
    try {
      leaves.current ??= await loadLeaves(prescriptions, fromBlock);
      const r = await proveReport({ key: reportKey, batchId, kind, leaves: leaves.current });
      setReport({ text: encodeReport(r), batchId, kind });
    } catch (e) {
      setReport({
        error:
          e?.message === "not-in-tree"
            ? "This fill isn't in the report list, so it can't be reported anonymously. It may predate anonymous reports."
            : "Couldn't build the report. Check your connection and try again.",
      });
    } finally {
      setBusy(null);
    }
  };

  if (batches.length === 0) return null;
  return (
    <Card
      title="Tell the regulator, anonymously"
      subtitle="Your report proves you were given medicine from this batch, without saying who you are, which prescription it was, or which pharmacy filled it."
    >
      <ul className="divide-y divide-slate-100 text-sm">
        {batches.map((f) => (
          <li key={String(f.batchId)} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
            <span>
              Batch #{f.batchId.toString()} {f.recalled && <Badge tone="red">Recalled</Badge>}
            </span>
            <span className="flex flex-wrap gap-1.5">
              {f.recalled && (
                <ReportButton filed={filed[`${f.batchId}:${KIND.RECEIVED}`]} busy={busy} id={`${f.batchId}:${KIND.RECEIVED}`} onClick={() => make(f.batchId, KIND.RECEIVED)}>
                  I was given this
                </ReportButton>
              )}
              <ReportButton filed={filed[`${f.batchId}:${KIND.REACTION}`]} busy={busy} id={`${f.batchId}:${KIND.REACTION}`} onClick={() => make(f.batchId, KIND.REACTION)}>
                I had a reaction
              </ReportButton>
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-slate-500">Building a report takes a few seconds and downloads about 7 MB the first time. Each prescription can send each kind of report about a batch once.</p>
      {report && <ReportReady report={report} prescriptions={prescriptions} onClose={() => setReport(null)} />}
    </Card>
  );
}

function ReportButton({ filed, busy, id, onClick, children }) {
  if (filed) return <Badge tone="teal">Reported: {children.toString().toLowerCase()}</Badge>;
  return (
    <Button size="sm" variant="secondary" disabled={busy !== null} onClick={onClick}>
      {busy === id ? "Building proof…" : children}
    </Button>
  );
}

function ReportReady({ report, prescriptions, onClose }) {
  const [copied, setCopied] = useState(false);
  const [chainId, setChainId] = useState(null); // set when the relayer serves this chain
  const [sent, setSent] = useState(null); // { hash } | { error } | { busy }
  useEffect(() => {
    let live = true;
    Promise.all([relayerHealth(), prescriptions.runner.provider.getNetwork()]).then(([h, n]) => {
      if (live && h?.chains?.includes(Number(n.chainId))) setChainId(Number(n.chainId));
    }, () => {});
    return () => {
      live = false;
    };
  }, [prescriptions]);
  const sendNow = async () => {
    setSent({ busy: true });
    try {
      setSent({ hash: await relayReport(chainId, decodeReport(report.text)) });
    } catch (e) {
      setSent({ error: e.message });
    }
  };
  if (report.error) {
    return (
      <Modal title="Couldn't build the report" onClose={onClose}>
        <p className="text-sm text-rose-800">{report.error}</p>
      </Modal>
    );
  }
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report.text);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([report.text], { type: "text/plain" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `medtrace-report-batch-${report.batchId}.txt` });
    a.click();
    URL.revokeObjectURL(url);
  };
  return (
    <Modal title={`Your report on batch #${report.batchId}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          It says only that a patient {kindLabel(report.kind)}. Send it to the drug inspector or your pharmacist, by any route you like. They submit it to the ledger, where anyone can check it's genuine.
        </p>
        <textarea readOnly className={`${inputClass} h-28 font-mono text-xs`} value={report.text} aria-label="Report text" onFocus={(e) => e.target.select()} />
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" onClick={download}>
            Save as file
          </Button>
          <Button variant="secondary" onClick={copy}>{copied ? "Copied" : "Copy"}</Button>
          {chainId && !sent?.hash && (
            <Button disabled={sent?.busy} onClick={sendNow}>
              {sent?.busy ? "Sending…" : "Send it now"}
            </Button>
          )}
        </div>
        {chainId && !sent && <p className="text-xs text-slate-500">Or send it straight to the ledger through MedTrace's relayer, which pays the fee. The relayer sees your internet address but nothing that says who you are; handing the report to someone else avoids even that.</p>}
        {sent?.hash && (
          <p className="text-sm text-teal-800">
            Sent.{" "}
            {txLink(chainId, sent.hash) ? (
              <a className="underline" href={txLink(chainId, sent.hash)} target="_blank" rel="noreferrer">
                See it on the ledger
              </a>
            ) : (
              sent.hash
            )}
          </p>
        )}
        {sent?.error && <p className="text-sm text-rose-700">{sent.error}</p>}
      </div>
    </Modal>
  );
}

// The regulator's side: paste or open a patient's report, see what it
// claims, and put it on the ledger. The contract checks the proof.
export function SubmitReports({ prescriptions, onDone }) {
  const [text, setText] = useState("");
  const [check, setCheck] = useState(null);
  const report = decodeReport(text);
  const tx = useTx(() => {
    setText("");
    onDone?.();
  });

  useEffect(() => {
    if (!report) return setCheck(null);
    let live = true;
    readMany([
      [prescriptions, "isKnownReportRoot", report.root],
      [prescriptions, "isNullifierUsed", report.nullifier],
    ])
      .then(([known, used]) => live && setCheck({ known, used }))
      .catch(() => live && setCheck(null));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prescriptions, text]);

  const open = async (file) => {
    if (file && file.size < 10_000) setText(await file.text());
  };

  return (
    <Card title="Patient reports" subtitle="Anonymous reports from patients who were given a batch. Paste one, or open the file they sent. The ledger checks the proof; nothing in it identifies the patient.">
      <div className="space-y-3 text-sm">
        <textarea className={`${inputClass} h-20 font-mono text-xs`} value={text} onChange={(e) => setText(e.target.value)} placeholder="medtrace-report:…" aria-label="Patient report" />
        <div className="flex flex-wrap items-center justify-between gap-2">
          <input type="file" accept=".txt,text/plain" onChange={(e) => open(e.target.files?.[0])} className="text-xs" aria-label="Open a report file" />
          <Button disabled={!report || !check?.known || check?.used || tx.busy} onClick={() => tx.run(`Submit report on batch #${report.batchId}`, () => submitReport(prescriptions, report))}>
            {tx.busy ? "Submitting…" : "Submit report"}
          </Button>
        </div>
        {text.trim() && !report && <p className="text-rose-700">That isn't a MedTrace report.</p>}
        {report && (
          <p className="text-slate-600">
            A patient {kindLabel(report.kind)}: batch #{report.batchId.toString()}.{" "}
            {check?.used ? (
              <span className="text-amber-800">Already on the ledger.</span>
            ) : check && !check.known ? (
              <span className="text-rose-700">It refers to a list of fills this ledger has never had, so it can't be genuine.</span>
            ) : null}
          </p>
        )}
        <TxStatus state={tx.state} />
      </div>
    </Card>
  );
}
