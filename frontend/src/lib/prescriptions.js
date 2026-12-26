import { concat, hexlify, keccak256, randomBytes, toUtf8Bytes } from "ethers";
import { FIELD } from "./zk.js";

// A prescription's patient copy is a QR code holding its ID and a random
// patient code. Two values are derived from the code:
//   - the claim secret, which a pharmacy reveals on chain to fill it. The
//     chain keeps only keccak256(claim secret) until then.
//   - the report key, which never goes on chain. Each fill records a hash of
//     it, so the patient can later prove anonymously that they received a
//     batch (see lib/zk.js).
// Revealing the claim secret at a fill tells nobody the report key. Whoever
// holds the code (the patient, and the pharmacy they show it to) can fill the
// prescription and see its receipts. Nobody else can, and no patient identity
// is ever stored.

export const claimSecretOf = (code) => keccak256(concat([code, toUtf8Bytes("medtrace:claim")]));
export const reportKeyOf = (code) => BigInt(keccak256(concat([code, toUtf8Bytes("medtrace:report")]))) % FIELD;

export function newClaim() {
  const code = hexlify(randomBytes(32));
  return { code, hash: keccak256(claimSecretOf(code)) };
}

export const claimMatches = (code, rx) => keccak256(claimSecretOf(code)).toLowerCase() === rx.claimHash.toLowerCase();

// The link on the patient's copy: a public page, no wallet needed.
export const rxUrl = (rxId, code) => `${window.location.origin}${window.location.pathname}#/rx/${rxId}/${code.slice(2)}`;

// What a scanned or pasted prescription code holds, or null if it isn't one.
export function rxFromText(text) {
  const m = text.trim().match(/#\/rx\/(\d+)\/([0-9a-fA-F]{64})\s*$/);
  if (!m) return null;
  const code = `0x${m[2].toLowerCase()}`;
  return { rxId: BigInt(m[1]), code, secret: claimSecretOf(code), key: reportKeyOf(code) };
}

// Where a prescription stands right now, in words for the screen.
export function rxStatus(rx) {
  const remaining = rx.quantity - rx.dispensed;
  if (rx.cancelled) return { tone: "slate", label: "Cancelled", open: false, remaining };
  if (remaining === 0n) return { tone: "teal", label: "Fully dispensed", open: false, remaining };
  if (Date.now() / 1000 >= Number(rx.expiresAt)) return { tone: "red", label: "Expired", open: false, remaining };
  return { tone: "green", label: rx.dispensed > 0n ? "Partly dispensed" : "Active", open: true, remaining };
}

// The prescriber's own browser keeps each patient code it issued, so a lost
// printout can be reprinted from the same machine. Nothing leaves the browser;
// if storage is cleared or blocked, the code exists only on the printout.
const STORE = "medtrace.rxSecrets";

export function rememberSecret(chainId, rxId, code) {
  try {
    const all = JSON.parse(localStorage.getItem(STORE) || "{}");
    all[`${chainId}:${rxId}`] = code;
    localStorage.setItem(STORE, JSON.stringify(all));
  } catch {
    /* storage unavailable: the printout is the only copy */
  }
}

export function recallSecret(chainId, rxId) {
  try {
    return JSON.parse(localStorage.getItem(STORE) || "{}")[`${chainId}:${rxId}`] ?? null;
  } catch {
    return null;
  }
}
