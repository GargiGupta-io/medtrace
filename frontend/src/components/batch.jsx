import { useEffect, useState } from "react";
import { useTx } from "../hooks/useTx.js";
import { ROLES, roleLabel } from "../lib/roles.js";
import { shortAddr, toDate, units } from "../lib/format.js";
import { Badge, Button, Card, Field, Modal, TxStatus, inputClass } from "./ui.jsx";
import { batchStatus, hasLapsed, lapsesAt } from "../lib/ledger.js";
import { isQuantity, quantityProblem } from "../lib/validate.js";
import { BatchDocuments } from "./documents.jsx";
import { ColdChainSection } from "./coldchain.jsx";

// Batch pieces shared by the manufacturer, distributor and pharmacy dashboards.

export function InTransit({ items, nameOf, supply, onDone }) {
  const tx = useTx(onDone);
  return (
    <Card title="In transit" subtitle="Dispatched consignments the recipient hasn't accepted yet. Cancel returns the stock to you.">
      {items.length === 0 ? (
        <p className="text-sm text-slate-500">Nothing in transit.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {items.map((t) => (
            <li key={`${t.batchId}-${t.to}`} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="text-sm">
                <p className="font-medium">
                  Batch #{t.batchId.toString()} · {units(t.quantity)} units → {nameOf(t.to)}
                </p>
                <p className="text-xs text-slate-500">
                  {t.location} · sent {toDate(t.initiatedAt)} · {hasLapsed(t.initiatedAt) ? "lapsed, cancel to get it back" : `lapses ${toDate(lapsesAt(t.initiatedAt))}`}
                </p>
              </div>
              <Button size="sm" variant="secondary" disabled={tx.busy} onClick={() => tx.run(`Cancel batch #${t.batchId}`, () => supply.cancelTransfer(t.batchId, t.to))}>
                Cancel
              </Button>
            </li>
          ))}
        </ul>
      )}
      <TxStatus state={tx.state} />
    </Card>
  );
}

export function DispatchModal({ batch, participants, supply, self, verb = "Dispatch", onClose, onDone }) {
  const recipients = Object.values(participants).filter(
    (p) => p.active && (p.role === ROLES.DISTRIBUTOR || p.role === ROLES.PHARMACY) && p.address.toLowerCase() !== self?.toLowerCase()
  );
  const [to, setTo] = useState(recipients[0]?.address ?? "");
  const [quantity, setQuantity] = useState("");
  const [location, setLocation] = useState("");
  const tx = useTx(() => {
    onDone();
    setTimeout(onClose, 900);
  });

  const submit = (e) => {
    e.preventDefault();
    if (!isQuantity(quantity, batch.stock)) return;
    tx.run(verb, () => supply.transferCustody(batch.id, to, BigInt(quantity), location.trim()));
  };

  return (
    <Modal title={`${verb} batch #${batch.id} · ${batch.drugName}`} onClose={onClose}>
      <form onSubmit={submit} className="space-y-4">
        <Field label="Recipient" hint="Stock can only go to a registered distributor or pharmacy.">
          <select className={inputClass} value={to} onChange={(e) => setTo(e.target.value)} required>
            {recipients.map((p) => (
              <option key={p.address} value={p.address}>
                {p.name} · {roleLabel(p.role)} ({shortAddr(p.address)})
              </option>
            ))}
          </select>
        </Field>
        <Field label="Quantity" hint={quantityProblem(quantity, batch.stock) ? <span className="text-rose-700">{quantityProblem(quantity, batch.stock)}</span> : `You hold ${units(batch.stock)} units.`}>
          <input type="number" min="1" max={batch.stock.toString()} step="1" className={inputClass} value={quantity} onChange={(e) => setQuantity(e.target.value)} required />
        </Field>
        <Field label="Route / location">
          <input className={inputClass} value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Goa plant to Bengaluru hub" required />
        </Field>
        <p className="text-xs text-slate-500">The units leave your stock now and wait in escrow until the recipient accepts.</p>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button type="submit" disabled={tx.busy || !to || !isQuantity(quantity, batch.stock) || !location.trim()}>
            {tx.busy ? "Sending…" : verb}
          </Button>
        </div>
        <TxStatus state={tx.state} />
      </form>
    </Modal>
  );
}

const TRAIL_PAGE = 25;

// The custody trail, oldest first, a page at a time so a batch that has
// changed hands thousands of times still opens instantly. Older deployments
// without the paged reads fall back to loading the whole trail.
// What the trail needs for the v5 sections (private documents, cold chain)
// from a dashboard's wallet and ledger. Older deployments have neither.
export const trailContext = (wallet, ledger) => ({
  vault: wallet.contracts?.vault ?? null,
  cold: wallet.contracts?.cold ?? null,
  signer: wallet.signer,
  address: wallet.address,
  chainId: wallet.chainId,
  participants: ledger.participants,
  fromBlock: wallet.deployment.deployedBlock ?? 0,
});

export function TrailModal({ batch, supply, nameOf, onClose, ctx }) {
  const [trail, setTrail] = useState(null);
  const [total, setTotal] = useState(0);
  const [more, setMore] = useState({ busy: false, error: null });

  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const count = await supply.getCustodyHistoryCount(batch.id);
        const first = await supply.getCustodyHistoryPage(batch.id, 0, TRAIL_PAGE);
        if (live) {
          setTotal(Number(count));
          setTrail([...first]);
        }
      } catch {
        const all = await supply.getCustodyHistory(batch.id).catch(() => []);
        if (live) {
          setTotal(all.length);
          setTrail([...all]);
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [batch.id, supply]);

  const loadMore = async () => {
    setMore({ busy: true, error: null });
    try {
      const next = await supply.getCustodyHistoryPage(batch.id, trail.length, TRAIL_PAGE);
      setTrail((t) => [...t, ...next]);
      setMore({ busy: false, error: null });
    } catch (e) {
      setMore({ busy: false, error: e?.shortMessage || e?.message });
    }
  };

  return (
    <Modal title={`Custody trail · batch #${batch.id}`} onClose={onClose}>
      {!trail ? (
        <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div className="max-h-[60vh] overflow-y-auto">
          <ol className="relative space-y-4 border-l border-slate-200 pl-5">
            {trail.map((r, i) => (
              <li key={i} className="text-sm">
                <span className="absolute -left-[5px] mt-1.5 h-2.5 w-2.5 rounded-full bg-teal-600" />
                <p className="font-medium">{i === 0 ? `Manufactured by ${nameOf(r.to)}` : `${nameOf(r.from)} → ${nameOf(r.to)}`}</p>
                <p className="text-xs text-slate-500">
                  {units(r.quantity)} units · {r.location} · {toDate(r.timestamp)}
                </p>
              </li>
            ))}
          </ol>
          {trail.length < total && (
            <div className="mt-4 flex items-center gap-3">
              <Button size="sm" variant="secondary" disabled={more.busy} onClick={loadMore}>
                {more.busy ? "Loading…" : `Show ${Math.min(TRAIL_PAGE, total - trail.length)} more`}
              </Button>
              <span className="text-xs text-slate-500">
                {trail.length} of {total} entries
              </span>
            </div>
          )}
          {more.error && <p className="mt-2 text-xs text-rose-700">{more.error}</p>}
        </div>
      )}
      <p className="mt-4 text-xs text-slate-500">Every entry is a confirmed, signed transaction. None can be edited or deleted.</p>
      {ctx?.cold && <ColdChainSection batch={batch} nameOf={nameOf} {...ctx} />}
      {ctx?.vault && <BatchDocuments batch={batch} nameOf={nameOf} {...ctx} />}
    </Modal>
  );
}

// Consignments sent to me that I haven't accepted or rejected yet.
// Accepting confirms physical receipt and moves the units into my stock.
// Rejecting returns them to the sender and always works, even on a recalled batch.
export function IncomingConsignments({ items, nameOf, supply, onDone }) {
  const tx = useTx(onDone);
  const [rejecting, setRejecting] = useState(null);
  return (
    <Card title="Incoming consignments" subtitle="Accept once the goods physically arrive. Reject sends them back to the sender.">
      {items.length === 0 ? (
        <p className="text-sm text-slate-500">Nothing waiting for you.</p>
      ) : (
        <ul className="divide-y divide-slate-100">
          {items.map((t) => (
            <li key={`${t.batchId}-${t.from}`} className="flex flex-wrap items-center justify-between gap-3 py-3">
              <div className="text-sm">
                <p className="font-medium">
                  Batch #{t.batchId.toString()} · {units(t.quantity)} units from {nameOf(t.from)}
                </p>
                <p className="text-xs text-slate-500">
                  {t.location} · sent {toDate(t.initiatedAt)} ·{" "}
                  {hasLapsed(t.initiatedAt) ? <span className="text-rose-700">lapsed {toDate(lapsesAt(t.initiatedAt))}, can only go back</span> : `accept by ${toDate(lapsesAt(t.initiatedAt))}`}
                </p>
              </div>
              <div className="flex gap-1.5">
                {hasLapsed(t.initiatedAt) ? (
                  <Button size="sm" variant="secondary" disabled={tx.busy} onClick={() => tx.run(`Send batch #${t.batchId} back`, () => supply.expireTransfer(t.batchId, t.to))}>
                    Send back
                  </Button>
                ) : (
                  <>
                    <Button size="sm" variant="secondary" disabled={tx.busy} onClick={() => setRejecting(t)}>
                      Reject
                    </Button>
                    <Button size="sm" disabled={tx.busy} onClick={() => tx.run(`Accept batch #${t.batchId}`, () => supply.acceptConsignment(t.batchId))}>
                      Accept
                    </Button>
                  </>
                )}
              </div>
            </li>
          ))}
        </ul>
      )}
      <TxStatus state={tx.state} />
      {rejecting && <RejectModal item={rejecting} nameOf={nameOf} supply={supply} onClose={() => setRejecting(null)} onDone={onDone} />}
    </Card>
  );
}

function RejectModal({ item, nameOf, supply, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const tx = useTx(() => {
    onDone();
    setTimeout(onClose, 900);
  });
  return (
    <Modal title={`Reject batch #${item.batchId}`} onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          tx.run("Reject", () => supply.rejectConsignment(item.batchId, reason.trim()));
        }}
        className="space-y-4"
      >
        <p className="text-sm text-slate-600">
          {units(item.quantity)} units go back to {nameOf(item.from)}. The reason is recorded on chain.
        </p>
        <Field label="Reason">
          <input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Seal broken on arrival" required />
        </Field>
        <div className="flex justify-end gap-2">
          <Button type="button" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="danger" disabled={tx.busy}>
            {tx.busy ? "Rejecting…" : "Reject consignment"}
          </Button>
        </div>
        <TxStatus state={tx.state} />
      </form>
    </Modal>
  );
}

// Batches someone holds, soonest expiry first. Each role passes its own buttons.
export function StockTable({ rows, nameOf, actions, empty = "You don't hold any stock yet." }) {
  if (rows.length === 0) return <p className="text-sm text-slate-500">{empty}</p>;
  return (
    <div className="-mx-5 -my-5 overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-xs uppercase tracking-wide text-slate-500">
          <tr>
            <th className="px-5 py-3 font-medium">Batch</th>
            <th className="px-3 py-3 font-medium">Drug</th>
            <th className="whitespace-nowrap px-3 py-3 text-right font-medium">In stock</th>
            <th className="px-3 py-3 font-medium">Expiry</th>
            <th className="px-3 py-3 font-medium">Status</th>
            <th className="px-5 py-3 text-right font-medium">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map((b) => {
            const status = batchStatus(b);
            return (
              <tr key={b.id} className="align-top">
                <td className="px-5 py-3 font-mono text-xs text-slate-600">#{b.id.toString()}</td>
                <td className="px-3 py-3">
                  <p className="font-medium">{b.drugName}</p>
                  <p className="text-xs text-slate-500">Made by {nameOf(b.manufacturer)}</p>
                </td>
                <td className="px-3 py-3 text-right tabular-nums">{units(b.stock)}</td>
                <td className="whitespace-nowrap px-3 py-3">{toDate(b.expiryDate)}</td>
                <td className="px-3 py-3">
                  <Badge tone={status.tone}>{status.label}</Badge>
                </td>
                <td className="px-5 py-3">
                  <div className="flex justify-end gap-1.5">{actions(b, status)}</div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// Freezes a batch everywhere. Open to the batch's manufacturer and to regulators.
export function RecallModal({ batch, inventory, nameOf, onClose, onDone }) {
  const [reason, setReason] = useState("");
  const tx = useTx(onDone);
  return (
    <Modal title={`Recall batch #${batch.id} · ${batch.drugName}`} onClose={onClose}>
      {tx.state.status === "done" ? (
        <div className="space-y-3 text-sm">
          <p className="font-medium text-rose-700">Batch #{batch.id.toString()} is frozen across the network.</p>
          <p className="text-slate-600">Nobody can transfer, accept or dispense it from block {tx.state.block}. Contact everyone who has units, or has units on the way:</p>
          <ul className="list-disc space-y-1 pl-5">
            {batch.holders
              .filter((h) => nameOf(h) !== "In transit")
              .map((h) => (
                <li key={h}>{nameOf(h)}</li>
              ))}
            {(batch.pendingTo ?? []).map((r) => (
              <li key={`to-${r}`}>{nameOf(r)} (consignment on the way: they can only reject it now)</li>
            ))}
          </ul>
          <div className="flex justify-end">
            <Button onClick={onClose}>Done</Button>
          </div>
        </div>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            tx.run("Recall", () => inventory.flagRecall(batch.id, reason.trim()));
          }}
          className="space-y-4"
        >
          <p className="text-sm text-slate-600">
            One transaction freezes this batch everywhere: no transfers, no acceptances, no dispensing. It <span className="font-medium">cannot be undone.</span>
          </p>
          <Field label="Reason">
            <input className={inputClass} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Contamination found in QA retest" required />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="danger" disabled={tx.busy}>
              {tx.busy ? "Recalling…" : "Recall batch"}
            </Button>
          </div>
          <TxStatus state={tx.state} />
        </form>
      )}
    </Modal>
  );
}
