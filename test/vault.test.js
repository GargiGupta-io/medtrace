const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const role = (s) => ethers.id(s);
const MANUFACTURER = role("MANUFACTURER_ROLE");
const DISTRIBUTOR = role("DISTRIBUTOR_ROLE");
const REGULATOR = role("REGULATOR_ROLE");
const DAY = 86400;
const CID = "bafkreiencrypteddocument";
const HASH = ethers.id("the plaintext");

// What the browser would publish and send: a compressed secp256k1 public key
// and a 93-byte wrapped document key. The contract checks only their shape;
// the encryption itself is tested against frontend/src/lib/vault.js.
const publicKey = () => ethers.Wallet.createRandom().signingKey.compressedPublicKey;
const wrapped = () => ethers.hexlify(ethers.randomBytes(93));

describe("DocumentVault", function () {
  // A real DrugRegistry with a manufacturer, distributor and regulator, all
  // with published keys, and one batch. `outsider` is registered but has no
  // key; `stranger` isn't registered at all.
  async function deployFixture() {
    const [admin, mfg, dist, reg, outsider, stranger, forwarder] = await ethers.getSigners();
    const registry = await ethers.deployContract("DrugRegistry", [admin.address, ethers.ZeroAddress]);
    const mockSC = await ethers.deployContract("MockSupplyChainForRegistry");
    await registry.setSupplyChain(await mockSC.getAddress());
    await registry.setInventoryManager(admin.address);
    await registry.registerParticipant(mfg.address, "Cipla", "MFG-001", MANUFACTURER);
    await registry.registerParticipant(dist.address, "MedDist", "DST-001", DISTRIBUTOR);
    await registry.registerParticipant(reg.address, "CDSCO", "REG-001", REGULATOR);
    await registry.registerParticipant(outsider.address, "Other", "DST-002", DISTRIBUTOR);
    const now = await time.latest();
    await registry.connect(mfg).registerBatch("Paracetamol 500mg", "Paracetamol IP", now - DAY, now + 365 * DAY, 1000, "bafkreicert");

    const vault = await ethers.deployContract("DocumentVault", [await registry.getAddress(), forwarder.address]);
    for (const s of [mfg, dist, reg]) await vault.connect(s).setEncryptionKey(publicKey());
    return { registry, vault, admin, mfg, dist, reg, outsider, stranger, forwarder };
  }

  // Plus document 1: the manufacturer's lab results, shared with itself and
  // the regulator.
  async function withDocument() {
    const f = await deployFixture();
    await f.vault.connect(f.mfg).attachDocument(1, CID, HASH, "Lab results", [f.mfg.address, f.reg.address], [wrapped(), wrapped()]);
    return f;
  }

  describe("encryption keys", function () {
    it("publishes a participant's key and lets them replace it", async function () {
      const { vault, dist } = await loadFixture(deployFixture);
      const key = publicKey();
      await expect(vault.connect(dist).setEncryptionKey(key)).to.emit(vault, "EncryptionKeySet").withArgs(dist.address, key);
      expect(await vault.encryptionKey(dist.address)).to.equal(key);
    });

    it("returns empty bytes for an account with no key", async function () {
      const { vault, outsider } = await loadFixture(deployFixture);
      expect(await vault.encryptionKey(outsider.address)).to.equal("0x");
    });

    it("refuses an unregistered or revoked account", async function () {
      const { registry, vault, dist, stranger } = await loadFixture(deployFixture);
      await expect(vault.connect(stranger).setEncryptionKey(publicKey()))
        .to.be.revertedWithCustomError(vault, "NotActiveParticipant")
        .withArgs(stranger.address);
      await registry.revokeParticipant(dist.address);
      await expect(vault.connect(dist).setEncryptionKey(publicKey())).to.be.revertedWithCustomError(vault, "NotActiveParticipant");
    });

    it("refuses anything but a 33-byte compressed key", async function () {
      const { vault, dist } = await loadFixture(deployFixture);
      const uncompressed = ethers.Wallet.createRandom().signingKey.publicKey;
      const badPrefix = "0x04" + publicKey().slice(4);
      for (const key of ["0x", uncompressed, badPrefix, publicKey() + "00"]) {
        await expect(vault.connect(dist).setEncryptionKey(key)).to.be.revertedWithCustomError(vault, "InvalidPublicKey");
      }
    });
  });

  describe("attaching", function () {
    it("records the document and a wrapped key for each reader", async function () {
      const { vault, mfg, reg, dist } = await loadFixture(deployFixture);
      const [k1, k2] = [wrapped(), wrapped()];
      await expect(vault.connect(mfg).attachDocument(1, CID, HASH, "Lab results", [mfg.address, reg.address], [k1, k2]))
        .to.emit(vault, "DocumentAttached")
        .withArgs(1, 1, mfg.address, CID, HASH, "Lab results")
        .and.to.emit(vault, "DocumentShared")
        .withArgs(1, mfg.address, k1)
        .and.to.emit(vault, "DocumentShared")
        .withArgs(1, reg.address, k2);

      const doc = await vault.getDocument(1);
      expect([doc.batchId, doc.uploader, doc.cid, doc.contentHash, doc.kind]).to.deep.equal([1n, mfg.address, CID, HASH, "Lab results"]);
      expect(doc.attachedAt).to.equal(await time.latest());
      expect(await vault.documentCount()).to.equal(1n);
      expect([...(await vault.documentsOf(1))]).to.deep.equal([1n]);
      expect(await vault.canRead(1, reg.address)).to.equal(true);
      expect(await vault.canRead(1, dist.address)).to.equal(false);
    });

    it("lists a batch's documents oldest first", async function () {
      const { vault, mfg, dist } = await loadFixture(withDocument);
      await vault.connect(dist).attachDocument(1, "bafkreiinvoice", HASH, "Invoice", [dist.address], [wrapped()]);
      expect([...(await vault.documentsOf(1))]).to.deep.equal([1n, 2n]);
      expect([...(await vault.documentsOf(2))]).to.deep.equal([]);
      expect((await vault.getDocument(2)).uploader).to.equal(dist.address);
      expect((await vault.getDocument(1)).uploader).to.equal(mfg.address);
    });

    it("checks the caller, batch and document in order", async function () {
      const { registry, vault, mfg, stranger } = await loadFixture(deployFixture);
      const ok = [[mfg.address], [wrapped()]];
      await expect(vault.connect(stranger).attachDocument(1, CID, HASH, "x", ...ok)).to.be.revertedWithCustomError(vault, "NotActiveParticipant");
      await expect(vault.connect(mfg).attachDocument(2, CID, HASH, "x", ...ok)).to.be.revertedWithCustomError(vault, "BatchNotFound").withArgs(2);
      await expect(vault.connect(mfg).attachDocument(0, CID, HASH, "x", ...ok)).to.be.revertedWithCustomError(vault, "BatchNotFound");
      await expect(vault.connect(mfg).attachDocument(1, "", HASH, "x", ...ok)).to.be.revertedWithCustomError(vault, "EmptyCid");
      await expect(vault.connect(mfg).attachDocument(1, CID, HASH, "x".repeat(33), ...ok)).to.be.revertedWithCustomError(vault, "KindTooLong");
      await expect(vault.connect(mfg).attachDocument(1, CID, ethers.ZeroHash, "x", ...ok)).to.be.revertedWithCustomError(vault, "EmptyContentHash");
      await vault.connect(mfg).attachDocument(1, CID, HASH, "x".repeat(32), ...ok);
      await registry.pause("drill");
      await expect(vault.connect(mfg).attachDocument(1, CID, HASH, "x", ...ok)).to.be.revertedWithCustomError(vault, "Paused");
    });

    it("needs at least one valid reader", async function () {
      const { vault, mfg, dist, outsider, stranger } = await loadFixture(deployFixture);
      const attach = (readers, keys) => vault.connect(mfg).attachDocument(1, CID, HASH, "x", readers, keys);
      await expect(attach([], [])).to.be.revertedWithCustomError(vault, "NoReaders");
      await expect(attach(Array(21).fill(mfg.address), Array(21).fill(wrapped()))).to.be.revertedWithCustomError(vault, "TooManyReaders");
      await expect(attach([mfg.address, dist.address], [wrapped()])).to.be.revertedWithCustomError(vault, "LengthMismatch");
      await expect(attach([stranger.address], [wrapped()])).to.be.revertedWithCustomError(vault, "NotActiveParticipant").withArgs(stranger.address);
      await expect(attach([outsider.address], [wrapped()])).to.be.revertedWithCustomError(vault, "NoEncryptionKey").withArgs(outsider.address);
      await expect(attach([dist.address], ["0x" + "00".repeat(92)])).to.be.revertedWithCustomError(vault, "InvalidWrappedKey");
      await expect(attach([dist.address, dist.address], [wrapped(), wrapped()])).to.be.revertedWithCustomError(vault, "AlreadyShared").withArgs(1, dist.address);
    });
  });

  describe("sharing later", function () {
    it("lets the uploader give the key to someone else", async function () {
      const { vault, mfg, dist } = await loadFixture(withDocument);
      const k = wrapped();
      await expect(vault.connect(mfg).shareDocument(1, [dist.address], [k])).to.emit(vault, "DocumentShared").withArgs(1, dist.address, k);
      expect(await vault.canRead(1, dist.address)).to.equal(true);
    });

    it("refuses anyone but the uploader, an unknown document, or a repeat", async function () {
      const { registry, vault, mfg, reg, dist } = await loadFixture(withDocument);
      await expect(vault.connect(reg).shareDocument(1, [dist.address], [wrapped()])).to.be.revertedWithCustomError(vault, "NotUploader").withArgs(1);
      await expect(vault.connect(mfg).shareDocument(2, [dist.address], [wrapped()])).to.be.revertedWithCustomError(vault, "DocumentNotFound").withArgs(2);
      await expect(vault.connect(mfg).shareDocument(0, [dist.address], [wrapped()])).to.be.revertedWithCustomError(vault, "DocumentNotFound");
      await expect(vault.connect(mfg).shareDocument(1, [reg.address], [wrapped()])).to.be.revertedWithCustomError(vault, "AlreadyShared");
      await registry.pause("drill");
      await expect(vault.connect(mfg).shareDocument(1, [dist.address], [wrapped()])).to.be.revertedWithCustomError(vault, "Paused");
    });

    it("can't share with a participant who has since been revoked", async function () {
      const { registry, vault, mfg, dist } = await loadFixture(withDocument);
      await registry.revokeParticipant(dist.address);
      await expect(vault.connect(mfg).shareDocument(1, [dist.address], [wrapped()])).to.be.revertedWithCustomError(vault, "NotActiveParticipant");
    });

    it("reverts DocumentNotFound for an unknown document", async function () {
      const { vault } = await loadFixture(withDocument);
      await expect(vault.getDocument(2)).to.be.revertedWithCustomError(vault, "DocumentNotFound");
    });
  });

  describe("through the forwarder", function () {
    it("takes the signer appended by the trusted forwarder as the caller", async function () {
      const { vault, dist, forwarder } = await loadFixture(deployFixture);
      const key = publicKey();
      const data = vault.interface.encodeFunctionData("setEncryptionKey", [key]) + dist.address.slice(2);
      await expect(forwarder.sendTransaction({ to: await vault.getAddress(), data })).to.emit(vault, "EncryptionKeySet").withArgs(dist.address, key);
      expect(await vault.isTrustedForwarder(forwarder.address)).to.equal(true);
    });
  });
});
