// Per-pack serials, built the way the frontend builds them: a random secret
// per pack, its commitment keccak256(secret), and a Merkle tree over leaves
// keccak256(keccak256(abi.encode(batchId, commitment))) with sorted-pair
// hashing, so OpenZeppelin's MerkleProof accepts the proofs.
const { ethers } = require("ethers");

const coder = ethers.AbiCoder.defaultAbiCoder();

const commitmentOf = (secret) => ethers.keccak256(secret);
const leafOf = (batchId, commitment) => ethers.keccak256(ethers.keccak256(coder.encode(["uint256", "bytes32"], [batchId, commitment])));
const hashPair = (a, b) => (BigInt(a) < BigInt(b) ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a])));

// Layers from the leaves up. An odd node out is carried up unchanged.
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

// n packs for a batch: secrets (go in the QR codes), commitments (go public
// on IPFS), the root (goes on chain), and a proof per pack.
function makeSerials(batchId, n) {
  const secrets = Array.from({ length: n }, () => ethers.hexlify(ethers.randomBytes(32)));
  const commitments = secrets.map(commitmentOf);
  const layers = buildLayers(commitments.map((c) => leafOf(batchId, c)));
  return { secrets, commitments, root: layers.at(-1)[0], proofs: secrets.map((_, i) => proofFor(layers, i)) };
}

module.exports = { makeSerials, commitmentOf, leafOf, buildLayers, proofFor };
