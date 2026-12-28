// POST /analyse: a written briefing on the risk watch's findings, from a
// Workers AI model (free tier). The findings are computed in the browser by
// plain rules (frontend/src/lib/risk.js) from public ledger data; the model
// only puts them in order and suggests what to do. Anything it says about a
// subject that wasn't in the findings is dropped, so it can't invent a batch.

const MAX_FINDINGS = 20;
const MODEL = "@cf/google/gemma-4-26b-a4b-it";

const SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    priorities: {
      type: "array",
      items: {
        type: "object",
        properties: { subject: { type: "string" }, why: { type: "string" }, action: { type: "string" } },
        required: ["subject", "why", "action"],
      },
    },
  },
  required: ["summary", "priorities"],
};

const SYSTEM = `You are an analyst for a drug regulator, reading findings from a pharmaceutical supply-chain ledger.
Each finding is a batch or a participant (manufacturer, distributor, pharmacy) with a risk score from 0 to 100 and the reasons for it.
Write for a busy drug inspector, in plain English:
- "summary": two or three sentences on the overall picture.
- "priorities": at most five, most urgent first. "subject" must be copied exactly from a finding's "subject" field. "why" is one sentence. "action" is one concrete next step an inspector can take (inspect a site, contact a holder, test samples, extend a hold, close a recall).
Use only the findings given. Do not invent batches, participants, numbers or events. Patient safety comes first: reactions and temperature excursions outrank paperwork problems.`;

export class BadInput extends Error {}

const clip = (s, n) => String(s ?? "").slice(0, n);

// Only what the briefing needs, with every string cut short.
export function cleanFindings(body) {
  const list = Array.isArray(body?.findings) ? body.findings.slice(0, MAX_FINDINGS) : null;
  if (!list?.length) throw new BadInput("Send at least one finding.");
  return list.map((f) => {
    if (f?.kind !== "batch" && f?.kind !== "participant") throw new BadInput("Each finding is a batch or a participant.");
    return {
      subject: `${f.kind}:${clip(f.id, 42)}`,
      label: clip(f.label, 80),
      score: Math.max(0, Math.min(100, Number(f.score) || 0)),
      reasons: (Array.isArray(f.reasons) ? f.reasons : []).slice(0, 8).map((r) => clip(r?.text, 140)),
    };
  });
}

function parse(result) {
  const raw = result?.response ?? result?.choices?.[0]?.message?.content ?? result;
  if (raw && typeof raw === "object") return raw;
  try {
    return JSON.parse(String(raw).replace(/^```(json)?|```$/g, "").trim());
  } catch {
    return null;
  }
}

export async function analyse(body, env) {
  const findings = cleanFindings(body);
  if (!env.AI) throw new Error("No AI binding.");
  const result = await env.AI.run(env.AI_MODEL || MODEL, {
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: JSON.stringify(findings) },
    ],
    response_format: { type: "json_schema", json_schema: SCHEMA },
    max_tokens: 700,
    temperature: 0.2,
  });
  const out = parse(result);
  if (!out || typeof out.summary !== "string") throw new Error("The model's answer wasn't readable.");
  const known = new Map(findings.map((f) => [f.subject, f.label]));
  const priorities = (Array.isArray(out.priorities) ? out.priorities : [])
    .filter((p) => known.has(String(p?.subject)))
    .slice(0, 5)
    .map((p) => ({ subject: p.subject, label: known.get(p.subject), why: clip(p.why, 300), action: clip(p.action, 300) }));
  return { summary: clip(out.summary, 800), priorities, model: env.AI_MODEL || MODEL, dropped: (out.priorities?.length ?? 0) - priorities.length };
}
