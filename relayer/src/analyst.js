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
- "priorities": at most five, most urgent first. "subject" must be copied exactly from a finding's "subject" field. "why" is one sentence. "action" is one full sentence: a concrete next step for the inspector that names the batch or participant it concerns and what to do, for example visiting a site, contacting whoever still holds the stock, testing retained samples, extending a hold, or chasing the remaining units of a recall.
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

// Models answer in a few shapes: an object, a JSON string, or JSON with
// text or a code fence around it. Take the outermost {...}.
function parse(result) {
  const raw = result?.response ?? result?.choices?.[0]?.message?.content ?? result;
  if (raw && typeof raw === "object" && typeof raw.summary === "string") return raw;
  const text = String(raw ?? "");
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

async function ask(env, findings) {
  const result = await env.AI.run(env.AI_MODEL || MODEL, {
    messages: [
      { role: "system", content: SYSTEM },
      { role: "user", content: JSON.stringify(findings) },
    ],
    response_format: { type: "json_schema", json_schema: SCHEMA },
    // Gemma 4 thinks before answering by default, and the thinking spends
    // the token budget, cutting the JSON short. The rules already did the
    // reasoning; the model only writes it up.
    chat_template_kwargs: { enable_thinking: false },
    max_tokens: 1500,
    temperature: 0.2,
  });
  const out = parse(result);
  if (!out || typeof out.summary !== "string") {
    console.error("analyst: unreadable answer", JSON.stringify(result).slice(0, 800));
    return null;
  }
  return out;
}

export async function analyse(body, env) {
  const findings = cleanFindings(body);
  if (!env.AI) throw new Error("No AI binding.");
  // A small model now and then answers badly; one retry fixes most of it.
  let out = null;
  for (let attempt = 0; attempt < 2 && !out; attempt++) {
    try {
      out = await ask(env, findings);
    } catch (e) {
      console.error("analyst: model call failed", String(e?.message ?? e).slice(0, 300));
    }
  }
  if (!out) throw new Error("The model's answer wasn't readable.");
  const known = new Map(findings.map((f) => [f.subject, f.label]));
  const priorities = (Array.isArray(out.priorities) ? out.priorities : [])
    .filter((p) => known.has(String(p?.subject)))
    .slice(0, 5)
    .map((p) => ({ subject: p.subject, label: known.get(p.subject), why: clip(p.why, 300), action: clip(p.action, 300) }));
  return { summary: clip(out.summary, 800), priorities, model: env.AI_MODEL || MODEL, dropped: (out.priorities?.length ?? 0) - priorities.length };
}
