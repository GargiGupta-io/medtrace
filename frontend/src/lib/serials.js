import { AbiCoder, concat, getBytes, hexlify, keccak256, randomBytes } from "ethers";
import { IPFS_GATEWAY } from "./ipfs.js";

// Per-pack serials (anti-clone). Every pack carries a random 32-byte secret
// in its QR code. Only the secret's commitment keccak256(secret) is ever made
// public: the batch's list of commitments sits on IPFS, and the chain keeps
// the Merkle root over leaves keccak256(keccak256(abi.encode(batchId, c))).
// Hashing pairs in sorted order matches OpenZeppelin's MerkleProof, which the
// contract verifies with. test/helpers/serials.js is the same code for the tests.

const coder = AbiCoder.defaultAbiCoder();

export const commitmentOf = (secret) => keccak256(secret);
export const leafOf = (batchId, commitment) => keccak256(keccak256(coder.encode(["uint256", "bytes32"], [batchId, commitment])));
const hashPair = (a, b) => (BigInt(a) < BigInt(b) ? keccak256(concat([a, b])) : keccak256(concat([b, a])));

function buildLayers(leaves) {
  const layers = [leaves];
  while (layers.at(-1).length > 1) {
    const prev = layers.at(-1);
    const next = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i], prev[i + 1]) : prev[i]);
    layers.push(next);
  }
  return layers;
}

function proofFor(layers, index) {
  const proof = [];
  for (let level = 0; level < layers.length - 1; level++) {
    const sibling = index ^ 1;
    if (sibling < layers[level].length) proof.push(layers[level][sibling]);
    index >>= 1;
  }
  return proof;
}

// A batch's public commitment list, as one tree. Built once per list.
export function serialTree(batchId, commitments) {
  const layers = buildLayers(commitments.map((c) => leafOf(batchId, c)));
  const index = new Map(commitments.map((c, i) => [c.toLowerCase(), i]));
  return {
    root: layers.at(-1)[0],
    has: (commitment) => index.has(commitment.toLowerCase()),
    proof: (commitment) => proofFor(layers, index.get(commitment.toLowerCase())),
  };
}

// New codes for `count` packs. The secrets exist only here and in the file
// the manufacturer downloads: they can't be recovered from the chain.
export function generatePacks(batchId, count) {
  const secrets = Array.from({ length: count }, () => hexlify(randomBytes(32)));
  const commitments = secrets.map(commitmentOf);
  return { secrets, commitments, root: serialTree(batchId, commitments).root };
}

// The link printed on a pack: the batch's Verify page plus the pack's secret.
export function packUrl(batchId, secret) {
  return `${window.location.origin}${window.location.pathname}#/verify/${batchId}/${secret.slice(2)}`;
}

// What a scanned or pasted pack code holds, or null if it isn't one.
export function packFromText(text) {
  const m = text.trim().match(/#\/verify\/(\d+)\/([0-9a-fA-F]{64})\s*$/);
  return m ? { batchId: BigInt(m[1]), secret: `0x${m[2].toLowerCase()}` } : null;
}

export const isSecret = (hex) => /^0x[0-9a-f]{64}$/i.test(hex) && getBytes(hex).length === 32;

// The commitment list as stored on IPFS. Checked against the on-chain root,
// so a swapped or corrupted file is caught instead of trusted.
export async function loadSerialList(batchId, set) {
  let json;
  try {
    const res = await fetch(`${IPFS_GATEWAY}${set.listCid}`);
    if (!res.ok) throw new Error(String(res.status));
    json = await res.json();
  } catch {
    throw new Error("Couldn't fetch this batch's pack list from IPFS. Try again in a moment.");
  }
  const commitments = Array.isArray(json?.commitments) ? json.commitments : [];
  const tree = serialTree(batchId, commitments);
  if (commitments.length !== Number(set.count) || tree.root.toLowerCase() !== set.root.toLowerCase()) {
    throw new Error("The pack list on IPFS doesn't match what the manufacturer registered on chain. Don't trust any pack codes for this batch until that's sorted out.");
  }
  return tree;
}
