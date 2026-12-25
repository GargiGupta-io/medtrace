import { hexlify, keccak256, randomBytes } from "ethers";

// A prescription's patient copy is a QR code holding its ID and a random
// secret. The chain keeps only keccak256(secret), so whoever holds the code
// (the patient, and the pharmacy they show it to) can fill it and see its
// receipts; nobody else can, and no patient identity is ever stored.

export function newClaim() {
  const secret = hexlify(randomBytes(32));
  return { secret, hash: keccak256(secret) };
}

export const claimMatches = (secret, rx) => keccak256(secret).toLowerCase() === rx.claimHash.toLowerCase();

// The link on the patient's copy: a public page, no wallet needed.
export const rxUrl = (rxId, secret) => `${window.location.origin}${window.location.pathname}#/rx/${rxId}/${secret.slice(2)}`;

// What a scanned or pasted prescription code holds, or null if it isn't one.
export function rxFromText(text) {
  const m = text.trim().match(/#\/rx\/(\d+)\/([0-9a-fA-F]{64})\s*$/);
  return m ? { rxId: BigInt(m[1]), secret: `0x${m[2].toLowerCase()}` } : null;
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

export function rememberSecret(chainId, rxId, secret) {
  try {
    const all = JSON.parse(localStorage.getItem(STORE) || "{}");
    all[`${chainId}:${rxId}`] = secret;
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
