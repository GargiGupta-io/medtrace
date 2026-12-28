// Uploads QA certificates to IPFS through Pinata, straight from the browser.
//
// The Pinata key is NEVER part of the app: anything in this bundle ships to
// every visitor. Each manufacturer pastes their own key, which is kept only
// in their own browser (localStorage) until they choose to forget it.

const UPLOAD_URL = import.meta.env.VITE_PINATA_UPLOAD_URL || "https://uploads.pinata.cloud/v3/files";
const KEY_NAME = "medtrace.pinataJwt";
// Name used before the project was renamed from BDIMS; read once and moved over.
const OLD_KEY_NAME = "bdims.pinataJwt";

// Where certificate links open. ipfs.io and dweb.link are moving to a
// service-worker-only gateway and refuse plain requests (HTTP 429), so we
// use Pinata's public gateway, which serves everything pinned there.
export const IPFS_GATEWAY = import.meta.env.VITE_IPFS_GATEWAY || "https://gateway.pinata.cloud/ipfs/";
export const MAX_CERTIFICATE_BYTES = 10 * 1024 * 1024;
export const CERTIFICATE_TYPES = "application/pdf,image/png,image/jpeg";

export function savedKey() {
  try {
    const old = localStorage.getItem(OLD_KEY_NAME);
    if (old && !localStorage.getItem(KEY_NAME)) localStorage.setItem(KEY_NAME, old);
    if (old) localStorage.removeItem(OLD_KEY_NAME);
    return localStorage.getItem(KEY_NAME) || "";
  } catch {
    return "";
  }
}

export function saveKey(jwt) {
  try {
    localStorage.setItem(KEY_NAME, jwt);
  } catch {
    /* private window: the key just lasts for this page */
  }
}

export function forgetKey() {
  try {
    localStorage.removeItem(KEY_NAME);
    localStorage.removeItem(OLD_KEY_NAME);
  } catch {
    /* nothing stored */
  }
}

// Returns the file's CID. "public" matters: Pinata's v3 API stores files
// privately by default, and a private file can't be opened from a gateway,
// so the verification page couldn't show the certificate.
async function upload(blob, filename, name, jwt) {
  const body = new FormData();
  body.append("file", blob, filename);
  body.append("network", "public");
  body.append("name", name);

  let res;
  try {
    res = await fetch(UPLOAD_URL, { method: "POST", headers: { Authorization: `Bearer ${jwt}` }, body });
  } catch {
    throw new Error("Couldn't reach Pinata. Check your connection.");
  }
  if (res.status === 401 || res.status === 403) throw new Error("Pinata rejected the key. It needs the Files: Write permission.");
  if (!res.ok) throw new Error(`Pinata refused the upload (HTTP ${res.status}).`);
  const json = await res.json();
  const cid = json?.data?.cid;
  if (!cid) throw new Error("Pinata didn't return a CID.");
  return cid;
}

export async function uploadCertificate(file, jwt) {
  if (file.size > MAX_CERTIFICATE_BYTES) throw new Error("The certificate is over 10 MB.");
  return upload(file, file.name, `medtrace-certificate-${file.name}`, jwt);
}

// An encrypted batch document (lib/vault.js). The bytes are ciphertext, and
// the name says only which batch it belongs to, not what it is.
export async function uploadSealedDocument(blob, batchId, jwt) {
  if (blob.size > MAX_CERTIFICATE_BYTES + 1024) throw new Error("The document is over 10 MB.");
  return upload(blob, `batch-${batchId}-document.bin`, `medtrace-batch-${batchId}-document`, jwt);
}

// A batch's public pack-commitment list. Holds no secrets: only hashes.
export async function uploadSerialList(batchId, commitments, jwt) {
  const blob = new Blob([JSON.stringify({ batchId: batchId.toString(), commitments })], { type: "application/json" });
  return upload(blob, `batch-${batchId}-packs.json`, `medtrace-batch-${batchId}-packs`, jwt);
}
