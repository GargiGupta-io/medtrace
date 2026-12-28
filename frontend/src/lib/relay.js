import { AbstractSigner, Contract } from "ethers";

// Gasless transactions (ERC-2771). With a relayer configured, the app gives
// every contract a RelayedSigner instead of the wallet's own: each
// transaction becomes a request the wallet signs for free (EIP-712), which the
// relayer (relayer/, a Cloudflare Worker) submits through MedTraceForwarder
// and pays for. The contracts see the wallet as the caller either way.
//
// Nothing else in the app changes: contract.method(...) still returns a
// transaction to wait on.

export const RELAYER_URL = import.meta.env.VITE_RELAYER_URL || "";

const TYPES = {
  ForwardRequest: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "gas", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint48" },
    { name: "data", type: "bytes" },
  ],
};
const forwarderAbi = ["function nonces(address owner) view returns (uint256)"];
const GAS_HEADROOM = 60_000n; // the forwarder's own checks, on top of the call
const LIFETIME = 30 * 60; // a signed request expires after half an hour

// Which chains the relayer serves, asked once.
let health = null;
export function relayerHealth() {
  if (!RELAYER_URL) return Promise.resolve(null);
  health ??= fetch(`${RELAYER_URL}/health`)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  return health;
}

export class RelayError extends Error {}

export class RelayedSigner extends AbstractSigner {
  constructor(inner, deployment) {
    super(inner.provider);
    this.inner = inner;
    this.deployment = deployment;
    this.forwarder = new Contract(deployment.contracts.MedTraceForwarder, forwarderAbi, inner.provider);
    this.relayed = true;
  }

  connect(provider) {
    return new RelayedSigner(this.inner.connect(provider), this.deployment);
  }

  getAddress() {
    return this.inner.getAddress();
  }

  signMessage(message) {
    return this.inner.signMessage(message);
  }

  signTypedData(domain, types, value) {
    return this.inner.signTypedData(domain, types, value);
  }

  signTransaction() {
    throw new RelayError("A relayed signer doesn't sign raw transactions.");
  }

  async sendTransaction(tx) {
    const provider = this.provider;
    const from = await this.getAddress();
    const call = { from, to: tx.to, data: tx.data ?? "0x" };
    if (tx.value && BigInt(tx.value) !== 0n) throw new RelayError("Gasless calls can't send ETH.");

    // As the wallet itself, so a revert comes back with its real reason
    // (the forwarder only reports that the call failed).
    await provider.call(call);
    const gas = (await provider.estimateGas(call)) + GAS_HEADROOM;

    const { chainId } = await provider.getNetwork();
    const request = {
      from,
      to: tx.to,
      value: 0n,
      gas,
      nonce: await this.forwarder.nonces(from),
      deadline: Math.floor(Date.now() / 1000) + LIFETIME,
      data: call.data,
    };
    const domain = { name: "MedTraceForwarder", version: "1", chainId, verifyingContract: this.deployment.contracts.MedTraceForwarder };
    const signature = await this.inner.signTypedData(domain, TYPES, request);

    const hash = await post("/relay", {
      chainId: Number(chainId),
      request: { ...request, value: "0", gas: request.gas.toString(), nonce: request.nonce.toString() },
      signature,
    });
    return waitForResponse(provider, hash);
  }
}

// A patient's anonymous report, sent by the relayer so the patient needs no
// wallet at all. The relayer checks the proof by simulating first.
export async function relayReport(chainId, report) {
  const s = (x) => (Array.isArray(x) ? x.map(s) : x.toString());
  return post("/report", { chainId, report: { batchId: s(report.batchId), kind: report.kind, root: s(report.root), nullifier: s(report.nullifier), a: s(report.a), b: s(report.b), c: s(report.c) } });
}

async function post(path, body) {
  let res;
  try {
    res = await fetch(`${RELAYER_URL}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new RelayError("Couldn't reach the relayer. Check your connection, or turn gasless off and pay the fee yourself.");
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok || !json.hash) throw new RelayError(json.error || `The relayer refused it (HTTP ${res.status}).`);
  return json.hash;
}

// The relayer answers as soon as it has sent; the node may take a moment to
// know the transaction.
async function waitForResponse(provider, hash) {
  for (let i = 0; i < 30; i++) {
    const tx = await provider.getTransaction(hash);
    if (tx) return tx;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new RelayError(`The relayer sent ${hash}, but the network doesn't know it yet. Check the explorer.`);
}
