// Test-side mirror of frontend/src/lib/zk.js: the same hashes, tree and proof
// formatting, so contract tests use exactly what the app will.
const path = require("node:path");
const { poseidon1, poseidon2, poseidon3 } = require("poseidon-lite");
const snarkjs = require("snarkjs");

const DEPTH = 16;
const FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
const ZK = path.join(__dirname, "..", "..", "frontend", "public", "zk");
const KIND = { RECEIVED: 1n, REACTION: 2n };

const leafOf = (key, batchId) => poseidon2([poseidon1([key]), BigInt(batchId)]);
const nullifierOf = (key, batchId, kind) => poseidon3([key, BigInt(batchId), BigInt(kind)]);

// zeros[i] is the root of an empty subtree of height i, matching the contract.
const zeros = [0n];
for (let i = 0; i < DEPTH; i++) zeros.push(poseidon2([zeros[i], zeros[i]]));

// Root and authentication path for `index` in a tree holding `leaves` from
// the left, every other slot empty.
function merkle(leaves, index) {
  let level = leaves.map(BigInt);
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
  return { root: level[0] ?? zeros[DEPTH], pathElements, pathIndices };
}

const rootOf = (leaves) => (leaves.length ? merkle(leaves, 0).root : zeros[DEPTH]);

// A Groth16 proof that `key` owns leaf `index`, ready for submitReport.
async function proveReport({ key, batchId, kind, leaves, index }) {
  const { root, pathElements, pathIndices } = merkle(leaves, index);
  const nullifier = nullifierOf(key, batchId, kind);
  const input = { root, batchId: BigInt(batchId), kind: BigInt(kind), nullifier, key, pathElements, pathIndices };
  const { proof, publicSignals } = await snarkjs.groth16.fullProve(input, path.join(ZK, "recall_report.wasm"), path.join(ZK, "recall_report.zkey"));
  return { root, nullifier, publicSignals, proof, ...toSolidity(proof) };
}

const toSolidity = (p) => ({
  a: [p.pi_a[0], p.pi_a[1]],
  b: [
    [p.pi_b[0][1], p.pi_b[0][0]],
    [p.pi_b[1][1], p.pi_b[1][0]],
  ],
  c: [p.pi_c[0], p.pi_c[1]],
});

// A random patient key in the field.
const randomKey = () => BigInt("0x" + require("node:crypto").randomBytes(31).toString("hex"));

module.exports = { DEPTH, FIELD, KIND, leafOf, nullifierOf, zeros, merkle, rootOf, proveReport, randomKey };
