const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { deployPrescriptions, FIELD, KIND, leafOf, nullifierOf, rootOf, zeros, DEPTH, proveReport, randomKey } = require("./helpers/zk");

const ADMIN = ethers.ZeroHash;
const MANUFACTURER = ethers.id("MANUFACTURER_ROLE");
const PHARMACY = ethers.id("PHARMACY_ROLE");
const PRESCRIBER = ethers.id("PRESCRIBER_ROLE");
const DAY = 86400;
const DRUG = "Amoxicillin 250mg";

const claim = () => {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  return { secret, hash: ethers.keccak256(secret) };
};

describe("Anonymous recall reports", function () {
  this.timeout(120000); // proofs take about half a second each

  // Two batches of the same drug at one pharmacy, and three patients, each
  // with a prescription and their own report key. Patient 0 is filled from
  // batch 1, patient 1 from batch 1 and batch 2, patient 2 from batch 2.
  async function filledFixture() {
    const [admin, scAccount, mfg, pharm, doctor, stranger] = await ethers.getSigners();
    const registry = await ethers.deployContract("MockRegistryForInventory");
    const inv = await ethers.deployContract("InventoryManager", [await registry.getAddress(), scAccount.address, ethers.ZeroAddress]);
    const rx = await deployPrescriptions(await registry.getAddress());
    await registry.setRole(ADMIN, admin.address);
    await registry.setRole(MANUFACTURER, mfg.address);
    await registry.setRole(PHARMACY, pharm.address);
    await registry.setRole(PRESCRIBER, doctor.address);
    await rx.setInventoryManager(await inv.getAddress());
    await inv.setPrescriptions(await rx.getAddress());
    const expiry = (await time.latest()) + 365 * DAY;
    for (const id of [1, 2]) {
      await registry.setBatch(id, mfg.address, expiry);
      await registry.setQuantity(id, 1000);
      await registry.setDrugName(id, DRUG);
      await inv.connect(scAccount).updateStock(id, ethers.ZeroAddress, mfg.address, 1000);
      await inv.connect(scAccount).updateStock(id, mfg.address, pharm.address, 100);
    }

    const patients = [];
    for (let i = 0; i < 3; i++) {
      const c = claim();
      await rx.connect(doctor).issuePrescription(DRUG, 30, (await time.latest()) + 30 * DAY, c.hash);
      patients.push({ rxId: i + 1, secret: c.secret, key: randomKey() });
    }
    const leaves = [];
    const fill = async (p, batchId) => {
      const leaf = leafOf(p.key, batchId);
      await inv.connect(pharm).dispensePrescribed(batchId, 5, p.rxId, p.secret, leaf);
      leaves.push(leaf);
    };
    await fill(patients[0], 1);
    await fill(patients[1], 1);
    await fill(patients[1], 2);
    await fill(patients[2], 2);
    // Frozen: loadFixture hands every test this same object.
    return { registry, inv, rx, pharm, stranger, patients, leaves: Object.freeze([...leaves]) };
  }

  const submit = (rx, r, batchId, kind, from) =>
    (from ? rx.connect(from) : rx).submitReport(batchId, kind, r.root, r.nullifier, r.a, r.b, r.c);

  describe("the report tree", function () {
    it("starts empty, and the empty root can't be proved against", async function () {
      const registry = await ethers.deployContract("MockRegistryForInventory");
      const rx = await deployPrescriptions(await registry.getAddress());
      expect(await rx.reportLeafCount()).to.equal(0n);
      expect(await rx.reportRoot()).to.equal(zeros[DEPTH]);
      expect(await rx.isKnownReportRoot(zeros[DEPTH])).to.equal(false);
      expect(await rx.REPORT_TREE_DEPTH()).to.equal(16n);
      expect([await rx.REPORT_RECEIVED(), await rx.REPORT_REACTION()]).to.deep.equal([1n, 2n]);
    });

    it("adds one leaf per fill, with the same root the app computes", async function () {
      const { rx, leaves } = await loadFixture(filledFixture);
      expect(await rx.reportLeafCount()).to.equal(4n);
      expect(await rx.reportRoot()).to.equal(rootOf(leaves));
      for (let n = 1; n <= leaves.length; n++) expect(await rx.isKnownReportRoot(rootOf(leaves.slice(0, n)))).to.equal(true);
    });

    it("announces each leaf with its index and the new root", async function () {
      const { rx, inv, pharm, patients, leaves } = await loadFixture(filledFixture);
      const leaf = leafOf(patients[0].key, 2);
      await expect(inv.connect(pharm).dispensePrescribed(2, 1, 1, patients[0].secret, leaf))
        .to.emit(rx, "ReportLeafAdded")
        .withArgs(4, leaf, rootOf([...leaves, leaf]));
    });

    it("refuses a zero leaf or one outside the field, undoing the dispense", async function () {
      const { rx, inv, pharm, patients } = await loadFixture(filledFixture);
      const p = patients[0];
      for (const bad of [0n, FIELD, ethers.MaxUint256]) {
        await expect(inv.connect(pharm).dispensePrescribed(1, 1, p.rxId, p.secret, bad)).to.be.revertedWithCustomError(rx, "InvalidReportLeaf");
      }
      await expect(inv.connect(pharm).dispensePrescribed(1, 1, p.rxId, p.secret, FIELD - 1n)).to.emit(rx, "ReportLeafAdded");
      expect(await inv.getFacilityStock(pharm.address, 1)).to.equal(89n); // 100 - 5 - 5 - 1
    });

    it("refuses a fill once the tree is full", async function () {
      const { rx, inv, pharm, patients } = await loadFixture(filledFixture);
      // Find reportLeafCount's storage slot (it holds 4 now) and jump it to capacity.
      const address = await rx.getAddress();
      let slot = -1;
      for (let s = 0; s < 64 && slot < 0; s++) {
        if (BigInt(await ethers.provider.getStorage(address, s)) !== 4n) continue;
        await ethers.provider.send("hardhat_setStorageAt", [address, ethers.toQuantity(s), ethers.toBeHex(1n << 16n, 32)]);
        if ((await rx.reportLeafCount()) === 1n << 16n) slot = s;
        else await ethers.provider.send("hardhat_setStorageAt", [address, ethers.toQuantity(s), ethers.toBeHex(4n, 32)]);
      }
      expect(slot).to.be.at.least(0);
      const p = patients[0];
      await expect(inv.connect(pharm).dispensePrescribed(1, 1, p.rxId, p.secret, leafOf(p.key, 1))).to.be.revertedWithCustomError(rx, "ReportTreeFull");
    });
  });

  describe("submitReport", function () {
    it("accepts a genuine patient's report and counts it, without naming the prescription", async function () {
      const { rx, patients, leaves } = await loadFixture(filledFixture);
      const p = patients[1];
      const r = await proveReport({ key: p.key, batchId: 2, kind: KIND.RECEIVED, leaves, index: 2 });
      const receipt = await (await submit(rx, r, 2, KIND.RECEIVED)).wait();
      await expect(receipt).to.be.ok;
      const [event] = receipt.logs.map((l) => rx.interface.parseLog(l)).filter(Boolean);
      expect(event.name).to.equal("RecallReported");
      expect([...event.args]).to.deep.equal([2n, 1n, nullifierOf(p.key, 2, KIND.RECEIVED)]);
      expect(await rx.reportCount(2, KIND.RECEIVED)).to.equal(1n);
      expect(await rx.reportCount(2, KIND.REACTION)).to.equal(0n);
      expect(await rx.isNullifierUsed(r.nullifier)).to.equal(true);
    });

    it("lets the same prescription report each kind once per batch", async function () {
      const { rx, patients, leaves } = await loadFixture(filledFixture);
      const p = patients[0];
      const received = await proveReport({ key: p.key, batchId: 1, kind: KIND.RECEIVED, leaves, index: 0 });
      await submit(rx, received, 1, KIND.RECEIVED);
      await expect(submit(rx, received, 1, KIND.RECEIVED)).to.be.revertedWithCustomError(rx, "ReportAlreadyFiled").withArgs(received.nullifier);
      // A fresh proof of the same claim has the same nullifier.
      const again = await proveReport({ key: p.key, batchId: 1, kind: KIND.RECEIVED, leaves, index: 0 });
      await expect(submit(rx, again, 1, KIND.RECEIVED)).to.be.revertedWithCustomError(rx, "ReportAlreadyFiled");
      const reaction = await proveReport({ key: p.key, batchId: 1, kind: KIND.REACTION, leaves, index: 0 });
      await submit(rx, reaction, 1, KIND.REACTION);
      expect([await rx.reportCount(1, KIND.RECEIVED), await rx.reportCount(1, KIND.REACTION)]).to.deep.equal([1n, 1n]);
    });

    it("counts different patients separately", async function () {
      const { rx, patients, leaves } = await loadFixture(filledFixture);
      await submit(rx, await proveReport({ key: patients[0].key, batchId: 1, kind: KIND.RECEIVED, leaves, index: 0 }), 1, KIND.RECEIVED);
      await submit(rx, await proveReport({ key: patients[1].key, batchId: 1, kind: KIND.RECEIVED, leaves, index: 1 }), 1, KIND.RECEIVED);
      expect(await rx.reportCount(1, KIND.RECEIVED)).to.equal(2n);
    });

    it("accepts a proof against an older root after more fills", async function () {
      const { rx, inv, pharm, patients, leaves } = await loadFixture(filledFixture);
      const r = await proveReport({ key: patients[2].key, batchId: 2, kind: KIND.RECEIVED, leaves, index: 3 });
      await inv.connect(pharm).dispensePrescribed(2, 1, patients[0].rxId, patients[0].secret, leafOf(patients[0].key, 2));
      expect(await rx.reportRoot()).to.not.equal(r.root);
      await expect(submit(rx, r, 2, KIND.RECEIVED)).to.emit(rx, "RecallReported");
    });

    it("can be submitted by anyone, even while the network is paused", async function () {
      const { rx, registry, stranger, patients, leaves } = await loadFixture(filledFixture);
      await registry.setPaused(true);
      const r = await proveReport({ key: patients[0].key, batchId: 1, kind: KIND.REACTION, leaves, index: 0 });
      await expect(submit(rx, r, 1, KIND.REACTION, stranger)).to.emit(rx, "RecallReported").withArgs(1, KIND.REACTION, r.nullifier);
    });

    it("refuses a proof moved to another batch or kind", async function () {
      const { rx, patients, leaves } = await loadFixture(filledFixture);
      const r = await proveReport({ key: patients[1].key, batchId: 1, kind: KIND.RECEIVED, leaves, index: 1 });
      await expect(submit(rx, r, 2, KIND.RECEIVED)).to.be.revertedWithCustomError(rx, "InvalidReportProof");
      await expect(submit(rx, r, 1, KIND.REACTION)).to.be.revertedWithCustomError(rx, "InvalidReportProof");
      await expect(rx.submitReport(1, KIND.RECEIVED, r.root, r.nullifier + 1n, r.a, r.b, r.c)).to.be.revertedWithCustomError(rx, "InvalidReportProof");
      const tampered = { ...r, a: [r.a[0], (BigInt(r.a[1]) + 1n).toString()] };
      await expect(submit(rx, tampered, 1, KIND.RECEIVED)).to.be.revertedWithCustomError(rx, "InvalidReportProof");
    });

    it("can't be proved by someone who never received the batch", async function () {
      const { patients, leaves } = await loadFixture(filledFixture);
      // Patient 0 was only filled from batch 1. Their key can't open any batch-2 leaf.
      await expect(proveReport({ key: patients[0].key, batchId: 2, kind: KIND.RECEIVED, leaves, index: 2 })).to.be.rejected;
      await expect(proveReport({ key: randomKey(), batchId: 1, kind: KIND.RECEIVED, leaves, index: 0 })).to.be.rejected;
    });

    it("reverts in order: bad kind, unknown root, already filed, bad proof", async function () {
      const { rx, patients, leaves } = await loadFixture(filledFixture);
      const r = await proveReport({ key: patients[0].key, batchId: 1, kind: KIND.RECEIVED, leaves, index: 0 });
      for (const kind of [0, 3]) {
        await expect(rx.submitReport(1, kind, 12345, r.nullifier, r.a, r.b, r.c)).to.be.revertedWithCustomError(rx, "InvalidReportKind").withArgs(kind);
      }
      await expect(rx.submitReport(1, 1, 12345, r.nullifier, r.a, r.b, r.c)).to.be.revertedWithCustomError(rx, "UnknownReportRoot").withArgs(12345);
      await submit(rx, r, 1, KIND.RECEIVED);
      const zero = [0, 0];
      await expect(rx.submitReport(1, 1, r.root, r.nullifier, zero, [zero, zero], zero)).to.be.revertedWithCustomError(rx, "ReportAlreadyFiled");
    });

    it("keeps a fill under 1M gas with its leaf, and a report under 0.3M", async function () {
      const { rx, inv, pharm, patients, leaves } = await loadFixture(filledFixture);
      const p = patients[0];
      const leaf = leafOf(p.key, 2);
      const fillGas = (await (await inv.connect(pharm).dispensePrescribed(2, 1, p.rxId, p.secret, leaf)).wait()).gasUsed;
      const r = await proveReport({ key: p.key, batchId: 2, kind: KIND.RECEIVED, leaves: [...leaves, leaf], index: 4 });
      const reportGas = (await (await submit(rx, r, 2, KIND.RECEIVED)).wait()).gasUsed;
      console.log(`      fill with leaf: ${fillGas} gas, report: ${reportGas} gas`);
      expect(fillGas).to.be.below(1000000n); // 16 Poseidon hashes at ~30k each
      expect(reportGas).to.be.below(300000n);
    });
  });
});
