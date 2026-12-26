pragma circom 2.1.6;

include "circomlib/circuits/poseidon.circom";

// An anonymous recall report. The prover shows they hold the key behind one
// of the fills recorded on chain, for the batch named in the report, without
// saying which fill.
//
// At each prescription fill the pharmacy appends
//     leaf = Poseidon(Poseidon(key), batchId)
// to an on-chain Merkle tree, where `key` comes from the patient's QR code
// and never goes on chain. A report reveals only the batch, the kind of
// report and a nullifier, Poseidon(key, batchId, kind), which stops the same
// prescription reporting the same thing about the same batch twice but
// can't be linked back to a leaf without the key.
template RecallReport(depth) {
    // Public: checked by the contract.
    signal input root;
    signal input batchId;
    signal input kind;
    signal input nullifier;

    // Private: stay on the patient's device.
    signal input key;
    signal input pathElements[depth];
    signal input pathIndices[depth];

    component identity = Poseidon(1);
    identity.inputs[0] <== key;

    component leaf = Poseidon(2);
    leaf.inputs[0] <== identity.out;
    leaf.inputs[1] <== batchId;

    // Walk from the leaf to the root. pathIndices[i] is 1 when the current
    // node is the right child at level i.
    signal node[depth + 1];
    signal left[depth];
    signal right[depth];
    component hash[depth];
    node[0] <== leaf.out;
    for (var i = 0; i < depth; i++) {
        pathIndices[i] * (1 - pathIndices[i]) === 0;
        left[i] <== node[i] + pathIndices[i] * (pathElements[i] - node[i]);
        right[i] <== pathElements[i] + pathIndices[i] * (node[i] - pathElements[i]);
        hash[i] = Poseidon(2);
        hash[i].inputs[0] <== left[i];
        hash[i].inputs[1] <== right[i];
        node[i + 1] <== hash[i].out;
    }
    root === node[depth];

    component nf = Poseidon(3);
    nf.inputs[0] <== key;
    nf.inputs[1] <== batchId;
    nf.inputs[2] <== kind;
    nullifier === nf.out;
}

component main {public [root, batchId, kind, nullifier]} = RecallReport(16);
