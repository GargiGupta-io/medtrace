// Per-width imports: the package index pulls in constants for all 16 widths.
import { poseidon1 } from "poseidon-lite/poseidon1";
import { poseidon2 } from "poseidon-lite/poseidon2";
import { poseidon3 } from "poseidon-lite/poseidon3";
import { queryAll } from "./contracts.js";

// Anonymous recall reports. Each prescription fill adds
//     leaf = Poseidon(Poseidon(key), batchId)
// to a Merkle tree on chain (Prescriptions.sol). The key comes from the
// patient's QR code and never leaves this browser. To report, the patient
// proves in zero knowledge (circuits/recall_report.circom) that one of the
// leaves is theirs and names the batch. The proof reveals only the batch,
// the kind of report and a nullifier that stops the same prescription
// reporting the same thing twice. Mirrors test/helpers/zk.js.

export const DEPTH = 16;
export const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const KIND = { RECEIVED: 1, REACTION: 2 };

export const leafOf = (key, batchId) => poseidon2([poseidon1([key]), BigInt(batchId)]);
export const nullifierOf = (key, batchId, kind) => poseidon3([key, BigInt(batchId), BigInt(kind)]);

const zeros = [0n];
for (let i = 0; i < DEPTH; i++) zeros.push(poseidon2([zeros[i], zeros[i]]));

function merkle(leaves, index) {
  let level = leaves;
  const pathElements = [];
  const pathIndices = [];
  let i = index;
  for (let d = 0; d < DEPTH; d++) {
    pathElements.push(level[i ^ 1] ?? zeros[d]);
    pathIndices.push(i & 1);
    const next = [];
    for (let j = 0; j < level.length; j += 2) next.push(poseidon2([level[j], level[j + 1] ?? zeros[d]]));
    level = next;
    i >>= 1;
  }
  return { root: level[0], pathElements, pathIndices };
}

// Every leaf in the tree, in order, read from the ReportLeafAdded events.
// Downloading all of them keeps it private which one is being looked for.
export async function loadLeaves(prescriptions, fromBlock) {
  const events = await queryAll(prescriptions, prescriptions.filters.ReportLeafAdded(), fromBlock);
  const leaves = [];
  for (const e of events) leaves[Number(e.args.index)] = e.args.leaf;
  return leaves;
}

const asset = (name) => `${import.meta.env.BASE_URL}zk/${name}`;

// Build the proof in this browser. About a second on a laptop; the 7 MB of
// circuit files download once and are then cached.
export async function proveReport({ key, batchId, kind, leaves }) {
  const index = leaves.indexOf(leafOf(key, batchId));
  if (index < 0) throw new Error("not-in-tree");
  const { root, pathElements, pathIndices } = merkle(leaves, index);
  const nullifier = nullifierOf(key, batchId, kind);
  const { groth16 } = await import("snarkjs");
  const input = { root, batchId: BigInt(batchId), kind: BigInt(kind), nullifier, key, pathElements, pathIndices };
  const { proof } = await groth16.fullProve(input, asset("recall_report.wasm"), asset("recall_report.zkey"));
  return {
    batchId: BigInt(batchId),
    kind,
    root,
    nullifier,
    a: [proof.pi_a[0], proof.pi_a[1]],
    b: [
      [proof.pi_b[0][1], proof.pi_b[0][0]],
      [proof.pi_b[1][1], proof.pi_b[1][0]],
    ],
    c: [proof.pi_c[0], proof.pi_c[1]],
  };
}

export const submitReport = (prescriptions, r) => prescriptions.submitReport(r.batchId, r.kind, r.root, r.nullifier, r.a, r.b, r.c);

// A report as text, to hand to the regulator: copy, paste, or save as a file.
// It holds only the proof and its public values, nothing about the patient.
const PREFIX = "medtrace-report:";
export function encodeReport(r) {
  const json = JSON.stringify({ v: 1, batchId: r.batchId.toString(), kind: r.kind, root: r.root.toString(), nullifier: r.nullifier.toString(), a: r.a, b: r.b, c: r.c });
  return PREFIX + btoa(json);
}

export function decodeReport(text) {
  try {
    const t = text.trim();
    if (!t.startsWith(PREFIX)) return null;
    const j = JSON.parse(atob(t.slice(PREFIX.length)));
    const num = (x) => typeof x === "string" && /^\d{1,78}$/.test(x);
    const ok =
      j.v === 1 && num(j.batchId) && num(j.root) && num(j.nullifier) && (j.kind === KIND.RECEIVED || j.kind === KIND.REACTION) &&
      j.a?.length === 2 && j.a.every(num) && j.c?.length === 2 && j.c.every(num) && j.b?.length === 2 && j.b.every((row) => row?.length === 2 && row.every(num));
    return ok ? { batchId: BigInt(j.batchId), kind: j.kind, root: BigInt(j.root), nullifier: BigInt(j.nullifier), a: j.a, b: j.b, c: j.c } : null;
  } catch {
    return null;
  }
}

export const kindLabel = (kind) => (Number(kind) === KIND.REACTION ? "had a reaction" : "was given it");
