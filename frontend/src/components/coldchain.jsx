import { useCallback, useEffect, useState } from "react";
import { useTx } from "../hooks/useTx.js";
import { toDate } from "../lib/format.js";
import { PRESETS, batchTemperatures, celsius, rangeLabel, signWindow, simulateReadings, simulatedSensor, toCentiC } from "../lib/coldchain.js";
import { Badge, Button, TxStatus } from "./ui.jsx";

// Each window as a bar from its lowest to highest reading, over the safe
// band. Red bars went outside it.
export function TemperatureChart({ range, windows }) {
  if (!range || windows.length === 0) return null;
  const shown = windows.slice(-48);
  const lo = Math.min(range.minCentiC, ...shown.map((w) => w.minCentiC)) - 100;
  const hi = Math.max(range.maxCentiC, ...shown.map((w) => w.maxCentiC)) + 100;
  const H = 120;
  const y = (c) => H - ((c - lo) / (hi - lo)) * H;
  const step = 100 / shown.length;
  return (
    <svg viewBox={`0 0 100 ${H}`} preserveAspectRatio="none" className="mt-2 h-28 w-full rounded bg-slate-50" role="img" aria-label={`Temperature by logging window, safe range ${rangeLabel(range)}`}>
      <rect x="0" width="100" y={y(range.maxCentiC)} height={y(range.minCentiC) - y(range.maxCentiC)} className="fill-teal-100" />
      {shown.map((w, i) => (
        <rect
          key={i}
          x={i * step + step * 0.2}
          width={step * 0.6}
          y={y(w.maxCentiC)}
          height={Math.max(1.5, y(w.minCentiC) - y(w.maxCentiC))}
          className={w.outside ? "fill-rose-600" : "fill-teal-700"}
        >
          <title>{`${toDate(w.windowEnd)}: ${celsius(w.minCentiC)} to ${celsius(w.maxCentiC)}`}</title>
        </rect>
      ))}
    </svg>
  );
}

function summaryLine(t) {
  const bad = t.windows.filter((w) => w.outside);
  if (t.windows.length === 0) return `Kept at ${rangeLabel(t.range)}. No readings logged yet.`;
  if (bad.length === 0) return `Kept at ${rangeLabel(t.range)}: ${t.windows.length} logged window${t.windows.length === 1 ? "" : "s"}, all in range.`;
  const worst = bad.reduce((a, w) => Math.max(a, w.maxCentiC - t.range.maxCentiC, t.range.minCentiC - w.minCentiC), 0);
  return `Should be ${rangeLabel(t.range)}. ${bad.length} of ${t.windows.length} windows went outside it, by up to ${(worst / 100).toFixed(1)} °C.`;
}

// For the public verification page: one line and the chart, no wallet.
export function ColdChainSummary({ t }) {
  const bad = t.windows.some((w) => w.outside);
  return (
    <div className="text-sm">
      <p className={bad ? "text-rose-800" : "text-slate-700"}>
        {bad && <Badge tone="red">Temperature excursion</Badge>} {summaryLine(t)}
      </p>
      <TemperatureChart {...t} />
    </div>
  );
}

// In the custody trail: the batch's temperature record, setting the range
// (its manufacturer), and a simulated data logger (anyone with a stake).
export function ColdChainSection({ batch, cold, signer, address, chainId, fromBlock, nameOf }) {
  const [t, setT] = useState(null);
  const load = useCallback(() => batchTemperatures(cold, batch.id, fromBlock).then(setT, () => setT(null)), [cold, batch.id, fromBlock]);
  useEffect(() => {
    load();
  }, [load]);
  const isMaker = batch.manufacturer?.toLowerCase() === address.toLowerCase();

  return (
    <section className="mt-6 border-t border-slate-200 pt-4">
      <h3 className="text-sm font-semibold">Cold chain</h3>
      {!t ? (
        <p className="mt-1 text-sm text-slate-500">Loading…</p>
      ) : !t.range ? (
        isMaker ? (
          <SetRange batch={batch} cold={cold} onDone={load} />
        ) : (
          <p className="mt-1 text-sm text-slate-500">Its manufacturer hasn't set a storage range, so this batch isn't temperature-monitored.</p>
        )
      ) : (
        <>
          <p className="mt-1 text-sm text-slate-700">{summaryLine(t)}</p>
          <TemperatureChart {...t} />
          {t.windows.filter((w) => w.outside).slice(-3).map((w, i) => (
            <p key={i} className="mt-1 text-xs text-rose-800">
              {toDate(w.windowEnd)}: {celsius(w.minCentiC)} to {celsius(w.maxCentiC)}, logged by {w.label || "a sensor"} ({nameOf(w.owner)})
            </p>
          ))}
          <SimulatedLogger batch={batch} cold={cold} signer={signer} address={address} chainId={chainId} range={t.range} onDone={load} />
        </>
      )}
    </section>
  );
}

function SetRange({ batch, cold, onDone }) {
  const [preset, setPreset] = useState(0);
  const tx = useTx(onDone);
  const p = PRESETS[preset];
  return (
    <div className="mt-2 space-y-2 text-sm">
      <p className="text-slate-600">Set its storage range to have data loggers watch it. Any reading outside the range puts the batch on hold automatically, and only a regulator can lift that hold. It can be set once.</p>
      <div className="flex flex-wrap items-center gap-2">
        <select className="rounded-md border border-slate-300 px-2 py-1.5 text-sm" value={preset} onChange={(e) => setPreset(Number(e.target.value))} aria-label="Storage range">
          {PRESETS.map((x, i) => (
            <option key={i} value={i}>
              {x.label}
            </option>
          ))}
        </select>
        <Button size="sm" disabled={tx.busy} onClick={() => tx.run(`Set batch #${batch.id} to ${p.label}`, () => cold.setRange(batch.id, toCentiC(p.min), toCentiC(p.max)))}>
          {tx.busy ? "Setting…" : "Set range"}
        </Button>
      </div>
      <TxStatus state={tx.state} />
    </div>
  );
}

// Plays a data logger: a key in this browser, registered to the account,
// that signs an hour's summary. On real hardware the key never leaves the
// device and a gateway submits the summary.
function SimulatedLogger({ batch, cold, signer, address, chainId, range, onDone }) {
  const [sensor] = useState(() => simulatedSensor(address, chainId));
  const [registered, setRegistered] = useState(null);
  const tx = useTx(() => {
    refresh();
    onDone();
  });
  const refresh = useCallback(() => {
    if (sensor) cold.sensorInfo(sensor.address).then((s) => setRegistered(s.owner.toLowerCase() === address.toLowerCase() && s.active), () => setRegistered(false));
  }, [cold, sensor, address]);
  useEffect(refresh, [refresh]);
  if (!sensor || registered === null) return null;

  const mid = (range.minCentiC + range.maxCentiC) / 200;
  const log = (spike) =>
    tx.run(spike === null ? "Log an hour in range" : `Log an hour with a spike to ${spike} °C`, async () => {
      const { summary, signature } = await signWindow(sensor, cold, batch.id, simulateReadings(mid, spike));
      return cold.connect(signer).submitReading(summary, signature);
    });
  const hot = Math.round(range.maxCentiC / 100 + 3.4);

  return (
    <div className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">
      <p className="font-medium">Simulated data logger</p>
      {!registered ? (
        <>
          <p className="mt-1 text-xs text-slate-600">Try the flow without hardware: this browser plays a logger with its own signing key, registered to your account.</p>
          <Button size="sm" className="mt-2" disabled={tx.busy} onClick={() => tx.run("Register this browser's data logger", () => cold.connect(signer).registerSensor(sensor.address, "Simulated logger"))}>
            Register logger
          </Button>
        </>
      ) : (
        <>
          <p className="mt-1 text-xs text-slate-600">
            Logger {sensor.address.slice(0, 8)}… signs an hour of readings. You need stock of this batch, or a consignment of it on its way to you.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" variant="secondary" disabled={tx.busy} onClick={() => log(null)}>
              Log an hour in range
            </Button>
            <Button size="sm" variant="secondary" disabled={tx.busy} onClick={() => log(hot)}>
              Log a spike to {hot} °C
            </Button>
          </div>
        </>
      )}
      <TxStatus state={tx.state} />
    </div>
  );
}
