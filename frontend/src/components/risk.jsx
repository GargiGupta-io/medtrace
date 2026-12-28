import { useEffect, useState } from "react";
import { RELAYER_URL, relayerHealth } from "../lib/relay.js";
import { loadFacts, scoreLedger } from "../lib/risk.js";
import { Badge, Button, Card } from "./ui.jsx";

const TONE = { high: "red", medium: "amber", low: "slate" };

// For regulators: the batches and participants to look at first, each score
// with its reasons, and an optional AI-written briefing on top.
export function RiskWatch({ contracts, fromBlock, participants, refreshKey }) {
  const [risk, setRisk] = useState(null);
  const [error, setError] = useState(null);
  const [analyst, setAnalyst] = useState(false);
  const [briefing, setBriefing] = useState(null); // { busy } | { error } | result

  useEffect(() => {
    let live = true;
    loadFacts(contracts, fromBlock, participants)
      .then((f) => live && setRisk(scoreLedger(f)))
      .catch(() => live && setError("Couldn't read the ledger for the risk watch."));
    relayerHealth().then((h) => live && setAnalyst(Boolean(h?.analyst)));
    return () => {
      live = false;
    };
  }, [contracts, fromBlock, participants, refreshKey]);

  const brief = async () => {
    setBriefing({ busy: true });
    const findings = [...risk.batches, ...risk.participants].slice(0, 20).map(({ kind, id, label, score, reasons }) => ({ kind, id, label, score, reasons: reasons.map((r) => ({ text: r.text })) }));
    try {
      const res = await fetch(`${RELAYER_URL}/analyse`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ findings }) });
      const json = await res.json().catch(() => ({}));
      setBriefing(res.ok ? json : { error: json.error || "The analyst didn't answer." });
    } catch {
      setBriefing({ error: "Couldn't reach the analyst." });
    }
  };

  const empty = risk && risk.batches.length === 0 && risk.participants.length === 0;
  return (
    <Card
      title="Risk watch"
      subtitle="Where to look first. Each score is plain rules over the ledger, with its reasons; nothing here is a verdict."
      action={analyst && risk && !empty && <Button size="sm" variant="secondary" disabled={briefing?.busy} onClick={brief}>{briefing?.busy ? "Writing…" : "Write a briefing"}</Button>}
    >
      {error && <p className="text-sm text-rose-700">{error}</p>}
      {!risk && !error && <p className="text-sm text-slate-500">Reading the ledger…</p>}
      {empty && <p className="text-sm text-slate-500">Nothing stands out: no excursions, reactions, refused consignments or unaccounted recalled stock.</p>}
      {briefing && !briefing.busy && <Briefing b={briefing} />}
      {risk && !empty && (
        <div className="grid gap-5 md:grid-cols-2">
          <RiskList title="Batches" items={risk.batches} />
          <RiskList title="Participants" items={risk.participants} />
        </div>
      )}
    </Card>
  );
}

function RiskList({ title, items }) {
  return (
    <div>
      <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
      {items.length === 0 ? (
        <p className="mt-2 text-sm text-slate-500">None flagged.</p>
      ) : (
        <ul className="mt-2 space-y-3">
          {items.slice(0, 6).map((x) => (
            <li key={x.id} className="text-sm">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{x.label}</span>
                <Badge tone={TONE[x.level]}>
                  {x.score} · {x.level}
                </Badge>
              </div>
              <ul className="mt-0.5 text-xs text-slate-600">
                {x.reasons.map((r) => (
                  <li key={r.rule}>
                    +{r.points} {r.text}
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Briefing({ b }) {
  if (b.error) return <p className="mb-4 text-sm text-rose-700">{b.error}</p>;
  return (
    <div className="mb-5 rounded-lg border border-teal-200 bg-teal-50 p-4 text-sm">
      <p className="text-slate-800">{b.summary}</p>
      {b.priorities.length > 0 && (
        <ol className="mt-3 list-decimal space-y-2 pl-5">
          {b.priorities.map((p) => (
            <li key={p.subject}>
              <span className="font-medium">{p.label}.</span> {p.why} <span className="text-teal-900">Next: {p.action}</span>
            </li>
          ))}
        </ol>
      )}
      <p className="mt-3 text-xs text-slate-500">Written by {b.model} from the findings below only. Check it against them before acting.</p>
    </div>
  );
}
