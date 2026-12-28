import { SigningKey, concat, getBytes, hexlify, keccak256, randomBytes, toUtf8Bytes, toUtf8String } from "ethers";
import { queryAll } from "./contracts.js";
import { IPFS_GATEWAY } from "./ipfs.js";

// Encrypted batch documents (contracts/DocumentVault.sol). Everything here
// runs in the browser, with ethers and WebCrypto only:
//
//   - A participant's document key pair is secp256k1, derived from a wallet
//     signature over KEY_MESSAGE. Wallets sign deterministically, so the same
//     wallet gets the same key on any device, and nothing needs storing.
//   - A file is encrypted with AES-256-GCM under a fresh random key.
//   - That key is wrapped for each reader: ECDH between a throwaway key pair
//     and the reader's public key, HKDF-SHA-256, then AES-GCM. A wrapped key
//     is 93 bytes: throwaway public key (33), IV (12), ciphertext (48).
//
// The encrypted file goes to IPFS; the wrapped keys go on chain as events.

const KEY_MESSAGE =
  "MedTrace document key\n\n" +
  "Signing this lets MedTrace open private batch documents shared with you. " +
  "It costs nothing and sends no transaction.\n\n" +
  "Only sign this on the MedTrace site: anyone with this signature can read your documents.";
const INFO = toUtf8Bytes("medtrace-vault-v1");
const MAGIC = toUtf8Bytes("MTV1");

const subtle = () => globalThis.crypto.subtle;
const aes = (raw, use) => subtle().importKey("raw", raw, "AES-GCM", false, [use]);

// The wallet's document key, cached per address for this page's lifetime.
const keyPairs = new Map();
export async function documentKey(signer) {
  const address = (await signer.getAddress()).toLowerCase();
  if (!keyPairs.has(address)) {
    keyPairs.set(
      address,
      signer.signMessage(KEY_MESSAGE).then((sig) => new SigningKey(keccak256(sig)))
    );
  }
  try {
    return await keyPairs.get(address);
  } catch (e) {
    keyPairs.delete(address); // declined in the wallet: ask again next time
    throw e;
  }
}

// HKDF over the ECDH x-coordinate, bound to both public keys.
async function wrappingKey(shared, ephemeralPub, readerPub, use) {
  const x = getBytes(shared).slice(1, 33);
  const ikm = await subtle().importKey("raw", x, "HKDF", false, ["deriveKey"]);
  return subtle().deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: getBytes(concat([ephemeralPub, readerPub])), info: INFO },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    [use]
  );
}

export async function wrapKey(fileKey, readerPub) {
  const ephemeral = new SigningKey(randomBytes(32));
  const ephemeralPub = ephemeral.compressedPublicKey;
  const kek = await wrappingKey(ephemeral.computeSharedSecret(readerPub), ephemeralPub, readerPub, "encrypt");
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, kek, fileKey));
  return hexlify(concat([ephemeralPub, iv, ct]));
}

export async function unwrapKey(wrapped, keyPair) {
  const b = getBytes(wrapped);
  if (b.length !== 93) throw new Error("bad-wrapped-key");
  const ephemeralPub = hexlify(b.slice(0, 33));
  const kek = await wrappingKey(keyPair.computeSharedSecret(ephemeralPub), ephemeralPub, keyPair.compressedPublicKey, "decrypt");
  return new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: b.slice(33, 45) }, kek, b.slice(45)));
}

// The encrypted file: "MTV1" | IV (12) | AES-GCM(header length (4) | JSON header | file bytes).
// The header keeps the file's name and type, which are private too.
export async function encryptFile(bytes, { name, type }) {
  const fileKey = randomBytes(32);
  const header = toUtf8Bytes(JSON.stringify({ name, type }));
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, header.length);
  const iv = randomBytes(12);
  const ct = new Uint8Array(await subtle().encrypt({ name: "AES-GCM", iv }, await aes(fileKey, "encrypt"), getBytes(concat([len, header, bytes]))));
  return { fileKey, sealed: getBytes(concat([MAGIC, iv, ct])), contentHash: keccak256(bytes) };
}

export async function decryptFile(sealed, fileKey) {
  const b = getBytes(sealed);
  if (hexlify(b.slice(0, 4)) !== hexlify(MAGIC)) throw new Error("not-a-document");
  const plain = new Uint8Array(await subtle().decrypt({ name: "AES-GCM", iv: b.slice(4, 16) }, await aes(fileKey, "decrypt"), b.slice(16)));
  const len = new DataView(plain.buffer).getUint32(0);
  const { name, type } = JSON.parse(toUtf8String(plain.slice(4, 4 + len)));
  return { name, type, bytes: plain.slice(4 + len) };
}

// --------------------------------------------------------------- the ledger

// Every document on the batch, with the readers and, if the wallet is one
// of them, its own wrapped key.
export async function batchDocuments(vault, batchId, fromBlock, me) {
  const ids = [...(await vault.documentsOf(batchId))];
  if (ids.length === 0) return [];
  const docs = await Promise.all(ids.map((id) => vault.getDocument(id)));
  const shares = await queryAll(vault, vault.filters.DocumentShared(), fromBlock);
  return docs.map((d, i) => {
    const id = ids[i];
    const mine = shares.filter((s) => s.args.docId === id);
    return {
      id,
      batchId: d.batchId,
      uploader: d.uploader,
      cid: d.cid,
      contentHash: d.contentHash,
      kind: d.kind,
      attachedAt: d.attachedAt,
      readers: mine.map((s) => s.args.reader),
      myKey: me ? mine.find((s) => s.args.reader.toLowerCase() === me.toLowerCase())?.args.wrappedKey ?? null : null,
    };
  });
}

// Published keys for these accounts; accounts without one are left out.
export async function publishedKeys(vault, accounts) {
  const keys = await Promise.all(accounts.map((a) => vault.encryptionKey(a)));
  return Object.fromEntries(accounts.map((a, i) => [a, keys[i]]).filter(([, k]) => k && k !== "0x"));
}

// Encrypt, upload, and return the arguments for attachDocument.
export async function sealForReaders(file, readerKeys, upload) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { fileKey, sealed, contentHash } = await encryptFile(bytes, { name: file.name, type: file.type });
  const readers = Object.keys(readerKeys);
  const wrapped = await Promise.all(readers.map((r) => wrapKey(fileKey, readerKeys[r])));
  const cid = await upload(new Blob([sealed], { type: "application/octet-stream" }));
  return { cid, contentHash, readers, wrapped };
}

// Download, decrypt and check a document this wallet can read.
export async function openDocument(doc, keyPair) {
  const res = await fetch(`${IPFS_GATEWAY}${doc.cid}`);
  if (!res.ok) throw new Error("download-failed");
  const fileKey = await unwrapKey(doc.myKey, keyPair);
  const file = await decryptFile(new Uint8Array(await res.arrayBuffer()), fileKey);
  if (keccak256(file.bytes) !== doc.contentHash) throw new Error("hash-mismatch");
  return file;
}
