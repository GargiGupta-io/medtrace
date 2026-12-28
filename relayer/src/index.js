// MedTrace relayer: a Cloudflare Worker that pays the gas so participants and
// patients don't need ETH.
//
//   GET  /health   which chains it serves, its address and balance
//   POST /relay    { chainId, request, signature }: a participant's signed
//                  ERC-2771 request, sent through MedTraceForwarder
//   POST /report   { chainId, report }: a patient's anonymous recall report,
//                  sent straight to Prescriptions.submitReport
//   POST /analyse  { findings }: an AI-written briefing on the risk watch
//                  (src/analyst.js); spends no ETH
//
// It can't act for anyone: the forwarder checks each request's signature,
// nonce and deadline, and the contracts see the signer as the caller. What it
// guards is its own ETH, so it only relays for registered participants, only
// to MedTrace contracts, only calls that succeed when simulated, and only so
// many a day per signer (and per internet address for reports).
import { Contract, JsonRpcProvider, Wallet } from "ethers";
import { bundledChains } from "./chains.js";
import { BadInput, analyse } from "./analyst.js";

const forwarderAbi = [
  "function execute((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) payable",
  "function verify((address from,address to,uint256 value,uint256 gas,uint48 deadline,bytes data,bytes signature) request) view returns (bool)",
];
const registryAbi = ["function isRegistered(address) view returns (bool)", "function hasRole(bytes32,address) view returns (bool)"];
const reportAbi = [
  "function submitReport(uint256 batchId,uint8 kind,uint256 root,uint256 nullifier,uint256[2] a,uint256[2][2] b,uint256[2] c)",
  "error InvalidReportKind(uint8 kind)",
  "error UnknownReportRoot(uint256 root)",
  "error ReportAlreadyFiled(uint256 nullifier)",
  "error InvalidReportProof()",
];
const REPORT_REASONS = {
  InvalidReportKind: "it isn't a kind of report the ledger takes",
  UnknownReportRoot: "it refers to a list of fills the ledger has never had",
  ReportAlreadyFiled: "this prescription has already sent this report",
  InvalidReportProof: "its proof doesn't check out",
};
const ADMIN_ROLE = "0x" + "00".repeat(32);
const MAX_GAS = 3_000_000n;
const MAX_LIFETIME = 60 * 60;
// Contracts a request may call. Not the forwarder itself, the Poseidon
// library or the proof verifier.
const TARGETS = ["DrugRegistry", "SupplyChain", "InventoryManager", "Prescriptions", "DocumentVault", "ColdChain"];

const json = (body, status, cors) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...cors } });

function corsFor(request, env) {
  const origin = request.headers.get("origin");
  const allowed = (env.ALLOWED_ORIGINS || "").split(",").map((s) => s.trim());
  return origin && allowed.includes(origin)
    ? { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", vary: "Origin" }
    : {};
}

// A daily counter in KV. Without KV (local runs) there's no limit.
async function overLimit(env, key, max) {
  if (!env.LIMITS) return false;
  const k = `${new Date().toISOString().slice(0, 10)}:${key}`;
  const n = Number((await env.LIMITS.get(k)) || 0);
  if (n >= Number(max)) return true;
  await env.LIMITS.put(k, String(n + 1), { expirationTtl: 60 * 60 * 48 });
  return false;
}

class Refusal extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function chainFor(chains, env, chainId) {
  const c = chains[Number(chainId)];
  if (!c) throw new Refusal("The relayer doesn't serve that network.");
  const provider = new JsonRpcProvider(c.rpc, Number(chainId), { staticNetwork: true });
  return { ...c, provider, wallet: new Wallet(env.RELAYER_KEY, provider) };
}

// The simulated call failed: say why, in the contract's own words if we can.
function reason(e) {
  return e?.revert?.name || e?.shortMessage || "it would fail";
}

async function relay(body, env, chains) {
  const { deployment, provider, wallet } = chainFor(chains, env, body?.chainId);
  const c = deployment.contracts;
  if (!c.MedTraceForwarder) throw new Refusal("This deployment has no forwarder, so it can't take gasless calls.");
  const r = body.request ?? {};
  const targets = TARGETS.map((n) => c[n]?.toLowerCase()).filter(Boolean);
  if (!targets.includes(String(r.to).toLowerCase())) throw new Refusal("That isn't a MedTrace contract.");
  if (String(r.value) !== "0") throw new Refusal("Gasless calls can't send ETH.");
  const gas = BigInt(r.gas ?? 0);
  if (gas <= 0n || gas > MAX_GAS) throw new Refusal("That request asks for too much gas.");
  const now = Math.floor(Date.now() / 1000);
  if (Number(r.deadline) <= now || Number(r.deadline) > now + MAX_LIFETIME) throw new Refusal("That request's deadline is out of range.");

  const registry = new Contract(c.DrugRegistry, registryAbi, provider);
  const [registered, admin] = await Promise.all([registry.isRegistered(r.from), registry.hasRole(ADMIN_ROLE, r.from)]);
  if (!registered && !admin) throw new Refusal("Only registered participants can send gasless calls.", 403);

  const forwarder = new Contract(c.MedTraceForwarder, forwarderAbi, wallet);
  const data = { from: r.from, to: r.to, value: 0n, gas, deadline: Number(r.deadline), data: r.data, signature: body.signature };
  if (!(await forwarder.verify(data))) throw new Refusal("The signature doesn't match the request, or it was already used.");
  try {
    await provider.call({ from: r.from, to: r.to, data: r.data });
  } catch (e) {
    throw new Refusal(`The contract would reject it: ${reason(e)}.`);
  }
  if (await overLimit(env, `relay:${String(r.from).toLowerCase()}`, env.DAILY_RELAYS || 60)) throw new Refusal("That account has used today's gasless allowance. Turn gasless off to pay the fee yourself.", 429);

  let gasLimit;
  try {
    gasLimit = (await forwarder.execute.estimateGas(data)) + 20_000n;
  } catch {
    // The call works on its own but not inside the request's gas allowance.
    throw new Refusal("The request doesn't allow enough gas for the call. Try again.");
  }
  const tx = await forwarder.execute(data, { gasLimit });
  return { hash: tx.hash };
}

async function report(body, env, chains, ip) {
  const { deployment, wallet } = chainFor(chains, env, body?.chainId);
  if (!deployment.contracts.Prescriptions) throw new Refusal("This deployment has no anonymous reports.");
  const r = body.report ?? {};
  const args = [r.batchId, r.kind, r.root, r.nullifier, r.a, r.b, r.c];
  const rx = new Contract(deployment.contracts.Prescriptions, reportAbi, wallet);
  try {
    await rx.submitReport.staticCall(...args);
  } catch (e) {
    throw new Refusal(`The ledger would reject this report: ${REPORT_REASONS[e?.revert?.name] ?? reason(e)}.`);
  }
  if (await overLimit(env, `report:${ip}`, env.DAILY_REPORTS || 10)) throw new Refusal("Too many reports from this connection today. Try again tomorrow, or hand it to your pharmacist.", 429);
  const tx = await rx.submitReport(...args);
  return { hash: tx.hash };
}

async function health(env, chains) {
  const ids = Object.keys(chains).map(Number);
  if (!env.RELAYER_KEY) return { chains: [], analyst: Boolean(env.AI), note: "No RELAYER_KEY set." };
  const out = { address: new Wallet(env.RELAYER_KEY).address, chains: [], balances: {}, analyst: Boolean(env.AI) };
  await Promise.all(
    ids.map(async (id) => {
      try {
        const { provider, wallet } = chainFor(chains, env, id);
        const balance = await provider.getBalance(wallet.address);
        out.balances[id] = balance.toString();
        if (balance > 0n) out.chains.push(id); // nothing to pay with, so don't offer it
      } catch {
        /* that chain's RPC is down: leave it out */
      }
    })
  );
  out.chains.sort();
  return out;
}

export async function handle(request, env, chains = bundledChains(env)) {
  const cors = corsFor(request, env);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  const { pathname } = new URL(request.url);
  const ip = request.headers.get("cf-connecting-ip") || "local";
  try {
    if (request.method === "GET" && pathname === "/health") return json(await health(env, chains), 200, cors);
    if (request.method !== "POST") return json({ error: "Not found." }, 404, cors);
    const body = await request.json().catch(() => null);
    if (pathname === "/analyse") {
      if (await overLimit(env, `analyse:${ip}`, env.DAILY_BRIEFINGS || 20)) throw new Refusal("That's today's allowance of briefings. The scores themselves still work.", 429);
      try {
        return json(await analyse(body, env), 200, cors);
      } catch (e) {
        if (e instanceof BadInput) throw new Refusal(e.message);
        console.error(e);
        throw new Refusal("The analyst couldn't write a briefing just now. The scores are unaffected.", 502);
      }
    }
    if (!env.RELAYER_KEY) throw new Refusal("The relayer isn't set up.", 503);
    if (pathname === "/relay") return json(await relay(body, env, chains), 200, cors);
    if (pathname === "/report") return json(await report(body, env, chains, ip), 200, cors);
    return json({ error: "Not found." }, 404, cors);
  } catch (e) {
    if (e instanceof Refusal) return json({ error: e.message }, e.status, cors);
    console.error(e);
    return json({ error: "The relayer couldn't send it. Try again, or turn gasless off." }, 502, cors);
  }
}

export default { fetch: (request, env) => handle(request, env) };
