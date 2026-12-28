import { useCallback, useEffect, useState } from "react";
import { useTx } from "../hooks/useTx.js";
import { saveKey, savedKey, uploadSealedDocument } from "../lib/ipfs.js";
import { ROLES } from "../lib/roles.js";
import { toDate } from "../lib/format.js";
import { batchDocuments, documentKey, openDocument, publishedKeys, sealForReaders, wrapKey, unwrapKey } from "../lib/vault.js";
import { Badge, Button, Field, TxStatus, inputClass } from "./ui.jsx";

// The props a dashboard passes to TrailModal for documents, or null when the
// deployment predates DocumentVault.
export const docsFor = (wallet, ledger) =>
  wallet.contracts?.vault
    ? { vault: wallet.contracts.vault, signer: wallet.signer, address: wallet.address, participants: ledger.participants, fromBlock: wallet.deployment.deployedBlock ?? 0 }
    : null;

// Private paperwork on a batch (contracts/DocumentVault.sol). The file is
// encrypted in this browser before it leaves; only the participants it's
// shared with can open it. Everyone can see that a document exists, who
// attached it and who can read it, but not what it says.
export function BatchDocuments({ batch, vault, signer, address, participants, fromBlock, nameOf }) {
  const [docs, setDocs] = useState(null);
  const [keys, setKeys] = useState({}); // address -> published public key
  const [error, setError] = useState(null);
  const [adding, setAdding] = useState(false);

  const load = useCallback(async () => {
    try {
      const active = Object.values(participants).filter((p) => p.active).map((p) => p.address);
      const [d, k] = await Promise.all([batchDocuments(vault, batch.id, fromBlock, address), publishedKeys(vault, active)]);
      setDocs(d);
      setKeys(k);
    } catch {
      setError("Couldn't load the documents.");
    }
  }, [vault, batch.id, fromBlock, address, participants]);

  useEffect(() => {
    load();
  }, [load]);

  const hasKey = Object.keys(keys).some((a) => a.toLowerCase() === address.toLowerCase());

  return (
    <section className="mt-6 border-t border-slate-200 pt-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Private documents</h3>
        {docs && hasKey && !adding && (
          <Button size="sm" variant="secondary" onClick={() => setAdding(true)}>
            Attach a document
          </Button>
        )}
      </div>
      <p className="mt-1 text-xs text-slate-500">Encrypted before upload. Only the participants it's shared with can open it.</p>
      {error && <p className="mt-2 text-sm text-rose-700">{error}</p>}
      {!docs && !error && <p className="mt-2 text-sm text-slate-500">Loading…</p>}
      {docs && !hasKey && <SetUpKey vault={vault} signer={signer} onDone={load} />}
      {docs && docs.length === 0 && hasKey && !adding && <p className="mt-2 text-sm text-slate-500">No documents on this batch yet.</p>}
      {docs && docs.length > 0 && (
        <ul className="mt-2 divide-y divide-slate-100 text-sm">
          {docs.map((d) => (
            <DocumentRow key={String(d.id)} doc={d} signer={signer} address={address} vault={vault} keys={keys} participants={participants} nameOf={nameOf} onDone={load} />
          ))}
        </ul>
      )}
      {adding && <AttachDocument batch={batch} vault={vault} signer={signer} address={address} keys={keys} participants={participants} nameOf={nameOf} onClose={() => setAdding(false)} onDone={load} />}
    </section>
  );
}

// One signature makes the key pair; one transaction publishes its public half.
function SetUpKey({ vault, signer, onDone }) {
  const tx = useTx(onDone);
  const [signing, setSigning] = useState(false);
  const setUp = async () => {
    setSigning(true);
    try {
      const pair = await documentKey(signer);
      setSigning(false);
      await tx.run("Publish your document key", () => vault.setEncryptionKey(pair.compressedPublicKey));
    } catch {
      setSigning(false);
    }
  };
  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
      <p className="text-slate-700">
        To send or receive private documents, set up a document key. Your wallet signs a fixed message (free), which makes the key; then one transaction publishes the part others encrypt to. The same wallet makes the same key on any device.
      </p>
      <Button size="sm" className="mt-2" disabled={signing || tx.busy} onClick={setUp}>
        {signing ? "Waiting for signature…" : tx.busy ? "Publishing…" : "Set up document key"}
      </Button>
      <TxStatus state={tx.state} />
    </div>
  );
}

const openError = (e) =>
  e?.message === "hash-mismatch"
    ? "The file doesn't match its fingerprint on the ledger. Don't trust it."
    : e?.message === "download-failed"
      ? "Couldn't download the file from IPFS. Try again in a minute."
      : e?.code === "ACTION_REJECTED"
        ? null
        : "Couldn't open it. It may have been encrypted for a different key.";

function DocumentRow({ doc, signer, address, vault, keys, participants, nameOf, onDone }) {
  const [state, setState] = useState(null);
  const [sharing, setSharing] = useState(false);
  const mine = doc.uploader.toLowerCase() === address.toLowerCase();

  const open = async () => {
    setState({ busy: true });
    try {
      const file = await openDocument(doc, await documentKey(signer));
      const url = URL.createObjectURL(new Blob([file.bytes], { type: file.type || "application/octet-stream" }));
      Object.assign(document.createElement("a"), { href: url, download: file.name || `document-${doc.id}` }).click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setState(null);
    } catch (e) {
      setState({ error: openError(e) });
    }
  };

  return (
    <li className="py-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span>
          <span className="font-medium">{doc.kind || "Document"}</span>
          <span className="text-xs text-slate-500">
            {" "}
            · {nameOf(doc.uploader)} · {toDate(doc.attachedAt)} · readable by {doc.readers.length}
          </span>
        </span>
        <span className="flex gap-1.5">
          {doc.myKey ? (
            <Button size="sm" variant="secondary" disabled={state?.busy} onClick={open}>
              {state?.busy ? "Decrypting…" : "Open"}
            </Button>
          ) : (
            <Badge>Not shared with you</Badge>
          )}
          {mine && doc.myKey && (
            <Button size="sm" variant="secondary" onClick={() => setSharing((s) => !s)}>
              Share
            </Button>
          )}
        </span>
      </div>
      {state?.error && <p className="mt-1 text-xs text-rose-700">{state.error}</p>}
      {sharing && <ShareDocument doc={doc} signer={signer} vault={vault} keys={keys} participants={participants} nameOf={nameOf} onDone={() => { setSharing(false); onDone(); }} />}
    </li>
  );
}

// Who a document can go to: active participants with a published key.
function ReaderPicker({ keys, participants, exclude, chosen, setChosen, nameOf }) {
  const options = Object.keys(keys).filter((a) => !exclude.has(a.toLowerCase()));
  if (options.length === 0) return <p className="text-xs text-slate-500">Nobody else has set up a document key yet.</p>;
  return (
    <div className="max-h-40 space-y-1 overflow-y-auto">
      {options.map((a) => (
        <label key={a} className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={chosen.has(a)} onChange={(e) => setChosen((c) => { const n = new Set(c); e.target.checked ? n.add(a) : n.delete(a); return n; })} />
          {nameOf(a)}
          {participants[a.toLowerCase()]?.role === ROLES.REGULATOR && <Badge tone="teal">Regulator</Badge>}
        </label>
      ))}
    </div>
  );
}

function AttachDocument({ batch, vault, signer, address, keys, participants, nameOf, onClose, onDone }) {
  const regulators = Object.keys(keys).filter((a) => participants[a.toLowerCase()]?.role === ROLES.REGULATOR && a.toLowerCase() !== address.toLowerCase());
  const [chosen, setChosen] = useState(() => new Set(regulators));
  const [file, setFile] = useState(null);
  const [kind, setKind] = useState("");
  const [jwt, setJwt] = useState(savedKey);
  const [sealing, setSealing] = useState(null);
  const tx = useTx(() => {
    onDone();
    onClose();
  });

  const self = Object.keys(keys).find((a) => a.toLowerCase() === address.toLowerCase());
  const submit = async (e) => {
    e.preventDefault();
    setSealing({ busy: true });
    try {
      const readerKeys = Object.fromEntries([self, ...chosen].map((a) => [a, keys[a]]));
      const sealed = await sealForReaders(file, readerKeys, (blob) => uploadSealedDocument(blob, batch.id, jwt.trim()));
      saveKey(jwt.trim());
      setSealing(null);
      await tx.run(`Attach "${kind}" to batch #${batch.id}`, () => vault.attachDocument(batch.id, sealed.cid, sealed.contentHash, kind.trim(), sealed.readers, sealed.wrapped));
    } catch (err) {
      setSealing({ error: err?.message || "Couldn't encrypt and upload the file." });
    }
  };

  return (
    <form onSubmit={submit} className="mt-3 space-y-3 rounded-lg border border-slate-200 p-3">
      <Field label="File" hint="Any file up to 10 MB. Its name and contents are encrypted too.">
        <input type="file" required onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="block w-full text-sm" aria-label="Document file" />
      </Field>
      <Field label="What it is" hint="Shown to everyone, so keep it general: Lab results, Invoice, Deviation report.">
        <input className={inputClass} value={kind} maxLength={32} required onChange={(e) => setKind(e.target.value)} placeholder="Lab results" />
      </Field>
      <Field label="Who can read it" hint="You always can. Regulators are ticked by default.">
        <ReaderPicker keys={keys} participants={participants} exclude={new Set([address.toLowerCase()])} chosen={chosen} setChosen={setChosen} nameOf={nameOf} />
      </Field>
      <Field label="Pinata key" hint="Stays in this browser. Only the encrypted file goes to Pinata.">
        <input className={inputClass} type="password" value={jwt} required onChange={(e) => setJwt(e.target.value)} placeholder="eyJ…" autoComplete="off" />
      </Field>
      {sealing?.error && <p className="text-sm text-rose-700">{sealing.error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" disabled={!file || !kind.trim() || sealing?.busy || tx.busy}>
          {sealing?.busy ? "Encrypting and uploading…" : tx.busy ? "Attaching…" : "Encrypt and attach"}
        </Button>
      </div>
      <TxStatus state={tx.state} />
    </form>
  );
}

// The uploader unwraps the file key with their own key and wraps it again
// for the new readers. The file itself isn't touched.
function ShareDocument({ doc, signer, vault, keys, participants, nameOf, onDone }) {
  const [chosen, setChosen] = useState(new Set());
  const [error, setError] = useState(null);
  const tx = useTx(onDone);
  const share = async () => {
    setError(null);
    try {
      const fileKey = await unwrapKey(doc.myKey, await documentKey(signer));
      const readers = [...chosen];
      const wrapped = await Promise.all(readers.map((a) => wrapKey(fileKey, keys[a])));
      await tx.run(`Share document #${doc.id}`, () => vault.shareDocument(doc.id, readers, wrapped));
    } catch (e) {
      if (e?.code !== "ACTION_REJECTED") setError("Couldn't re-encrypt the key for them.");
    }
  };
  return (
    <div className="mt-2 space-y-2 rounded-lg border border-slate-200 p-3">
      <ReaderPicker keys={keys} participants={participants} exclude={new Set(doc.readers.map((r) => r.toLowerCase()))} chosen={chosen} setChosen={setChosen} nameOf={nameOf} />
      <p className="text-xs text-slate-500">Sharing can't be undone: once someone has opened a file, they may keep a copy.</p>
      {error && <p className="text-xs text-rose-700">{error}</p>}
      <div className="flex justify-end">
        <Button size="sm" disabled={chosen.size === 0 || tx.busy} onClick={share}>
          {tx.busy ? "Sharing…" : `Share with ${chosen.size}`}
        </Button>
      </div>
      <TxStatus state={tx.state} />
    </div>
  );
}
