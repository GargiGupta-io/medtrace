const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { makeSerials } = require("./helpers/serials");
const { deployPrescriptions, prescriptionsFactory, LEAF } = require("./helpers/zk");

const role = (s) => ethers.id(s);
const ADMIN = ethers.ZeroHash;
const MANUFACTURER = role("MANUFACTURER_ROLE");
const PHARMACY = role("PHARMACY_ROLE");
const PRESCRIBER = role("PRESCRIBER_ROLE");
const DAY = 86400;
const DRUG = "Amoxicillin 250mg";

// A random claim secret, as printed on the patient's prescription QR code.
const claim = () => {
  const secret = ethers.hexlify(ethers.randomBytes(32));
  return { secret, hash: ethers.keccak256(secret) };
};

describe("Prescriptions", function () {
  // Real Prescriptions and InventoryManager on the mock registry. Batch 1 is
  // Amoxicillin (pharmacy holds 100), batch 2 is something else (holds 100).
  async function deployFixture() {
    const [admin, scAccount, mfg, pharm, doctor, doctor2, stranger] = await ethers.getSigners();
    const registry = await ethers.deployContract("MockRegistryForInventory");
    const inv = await ethers.deployContract("InventoryManager", [await registry.getAddress(), scAccount.address, ethers.ZeroAddress]);
    const rx = await deployPrescriptions(await registry.getAddress());
    await registry.setRole(ADMIN, admin.address);
    await registry.setRole(MANUFACTURER, mfg.address);
    await registry.setRole(PHARMACY, pharm.address);
    await registry.setRole(PRESCRIBER, doctor.address);
    await registry.setRole(PRESCRIBER, doctor2.address);
    await rx.setInventoryManager(await inv.getAddress());
    await inv.setPrescriptions(await rx.getAddress());

    const expiry = (await time.latest()) + 365 * DAY;
    for (const [id, name] of [[1, DRUG], [2, "Paracetamol 500mg"]]) {
      await registry.setBatch(id, mfg.address, expiry);
      await registry.setQuantity(id, 1000);
      await registry.setDrugName(id, name);
      await inv.connect(scAccount).updateStock(id, ethers.ZeroAddress, mfg.address, 1000);
      await inv.connect(scAccount).updateStock(id, mfg.address, pharm.address, 100);
    }
    return { registry, inv, rx, admin, scAccount, mfg, pharm, doctor, doctor2, stranger };
  }

  // Plus one prescription: 30 units of batch 1's drug, valid 30 days.
  async function withPrescription() {
    const f = await deployFixture();
    const c = claim();
    const expiresAt = (await time.latest()) + 30 * DAY;
    await f.rx.connect(f.doctor).issuePrescription(DRUG, 30, expiresAt, c.hash);
    return { ...f, c, expiresAt };
  }

  describe("wiring", function () {
    it("rejects a zero registry or verifier, and wires once, admin only", async function () {
      const { factory, verifier } = await prescriptionsFactory();
      await expect(factory.deploy(ethers.ZeroAddress, verifier, ethers.ZeroAddress)).to.be.revertedWithCustomError(factory, "ZeroAddress");
      await expect(factory.deploy(verifier, ethers.ZeroAddress, ethers.ZeroAddress)).to.be.revertedWithCustomError(factory, "ZeroAddress");

      const { rx, inv, stranger } = await loadFixture(deployFixture);
      await expect(rx.connect(stranger).setInventoryManager(stranger.address)).to.be.revertedWithCustomError(rx, "NotAdmin").withArgs(stranger.address);
      await expect(rx.setInventoryManager(ethers.ZeroAddress)).to.be.revertedWithCustomError(rx, "ZeroAddress");
      await expect(rx.setInventoryManager(stranger.address)).to.be.revertedWithCustomError(rx, "AddressAlreadySet");
      await expect(inv.connect(stranger).setPrescriptions(stranger.address)).to.be.revertedWithCustomError(inv, "NotAdmin");
      await expect(inv.setPrescriptions(ethers.ZeroAddress)).to.be.revertedWithCustomError(inv, "ZeroAddress");
      await expect(inv.setPrescriptions(stranger.address)).to.be.revertedWithCustomError(inv, "AddressAlreadySet");
    });

    it("announces both wirings", async function () {
      const [admin] = await ethers.getSigners();
      const registry = await ethers.deployContract("MockRegistryForInventory");
      await registry.setRole(ADMIN, admin.address);
      const rx = await deployPrescriptions(await registry.getAddress());
      const inv = await ethers.deployContract("InventoryManager", [await registry.getAddress(), admin.address, ethers.ZeroAddress]);
      await expect(rx.setInventoryManager(await inv.getAddress())).to.emit(rx, "InventoryManagerSet").withArgs(await inv.getAddress());
      await expect(inv.setPrescriptions(await rx.getAddress())).to.emit(inv, "PrescriptionsSet").withArgs(await rx.getAddress());
    });
  });

  describe("issuePrescription", function () {
    it("stores the prescription with no patient identity, only the claim hash", async function () {
      const { rx, doctor } = await loadFixture(deployFixture);
      const c = claim();
      const expiresAt = (await time.latest()) + 10 * DAY;
      await expect(rx.connect(doctor).issuePrescription(DRUG, 20, expiresAt, c.hash)).to.emit(rx, "PrescriptionIssued").withArgs(1, doctor.address, DRUG, 20, expiresAt);
      const p = await rx.getPrescription(1);
      expect([p.prescriber, p.expiresAt, p.cancelled, p.quantity, p.dispensed, p.claimHash, p.drugName]).to.deep.equal([doctor.address, BigInt(expiresAt), false, 20n, 0n, c.hash, DRUG]);
      expect(p.issuedAt).to.equal(BigInt(await time.latest()));
      expect(await rx.prescriptionCount()).to.equal(1n);
    });

    it("reverts in order: paused, not a prescriber, invalid", async function () {
      const { rx, registry, doctor, pharm } = await loadFixture(deployFixture);
      const now = await time.latest();
      const ok = [DRUG, 10, now + DAY, claim().hash];
      await registry.setPaused(true);
      await expect(rx.connect(pharm).issuePrescription(...ok)).to.be.revertedWithCustomError(rx, "Paused");
      await registry.setPaused(false);
      await expect(rx.connect(pharm).issuePrescription(...ok)).to.be.revertedWithCustomError(rx, "NotPrescriber").withArgs(pharm.address);

      for (const bad of [
        ["", 10, now + DAY, claim().hash],
        ["x".repeat(65), 10, now + DAY, claim().hash],
        [DRUG, 0, now + DAY, claim().hash],
        [DRUG, 10, now + DAY, ethers.ZeroHash],
        [DRUG, 10, now, claim().hash],
        [DRUG, 10, now + 2 * 365 * DAY, claim().hash], // over a year (the exact edge is tested below)
      ]) {
        await expect(rx.connect(doctor).issuePrescription(...bad)).to.be.revertedWithCustomError(rx, "InvalidPrescription");
      }
    });

    it("accepts the full year of validity", async function () {
      const { rx, doctor } = await loadFixture(deployFixture);
      const at = (await time.latest()) + 1;
      await time.setNextBlockTimestamp(at);
      await expect(rx.connect(doctor).issuePrescription(DRUG, 1, at + 365 * DAY, claim().hash)).to.emit(rx, "PrescriptionIssued");
      await time.setNextBlockTimestamp(at + 10);
      await expect(rx.connect(doctor).issuePrescription(DRUG, 1, at + 10 + 365 * DAY + 1, claim().hash)).to.be.revertedWithCustomError(rx, "InvalidPrescription");
    });
  });

  describe("cancelPrescription", function () {
    it("its prescriber withdraws it, and it can no longer be filled", async function () {
      const { rx, inv, pharm, doctor, c } = await loadFixture(withPrescription);
      await expect(rx.connect(doctor).cancelPrescription(1)).to.emit(rx, "PrescriptionCancelled").withArgs(1, doctor.address);
      expect((await rx.getPrescription(1)).cancelled).to.equal(true);
      await expect(inv.connect(pharm).dispensePrescribed(1, 5, 1, c.secret, LEAF)).to.be.revertedWithCustomError(rx, "PrescriptionIsCancelled").withArgs(1);
    });

    it("reverts in order: not found, not yours, already cancelled", async function () {
      const { rx, doctor, doctor2 } = await loadFixture(withPrescription);
      await expect(rx.connect(doctor).cancelPrescription(2)).to.be.revertedWithCustomError(rx, "PrescriptionNotFound").withArgs(2);
      await expect(rx.connect(doctor2).cancelPrescription(1)).to.be.revertedWithCustomError(rx, "NotYourPrescription").withArgs(doctor2.address);
      await rx.connect(doctor).cancelPrescription(1);
      await expect(rx.connect(doctor).cancelPrescription(1)).to.be.revertedWithCustomError(rx, "PrescriptionIsCancelled");
    });
  });

  describe("filling", function () {
    it("dispenses and records an exact-batch receipt, across several fills", async function () {
      const { rx, inv, pharm, c } = await loadFixture(withPrescription);
      await expect(inv.connect(pharm).dispensePrescribed(1, 20, 1, c.secret, LEAF))
        .to.emit(rx, "PrescriptionFilled")
        .withArgs(1, 1, pharm.address, 20, 10)
        .and.to.emit(inv, "DrugDispensed")
        .withArgs(1, pharm.address, 20);
      await inv.connect(pharm).dispensePrescribed(1, 10, 1, c.secret, LEAF);

      expect(await inv.getFacilityStock(pharm.address, 1)).to.equal(70n);
      expect((await rx.getPrescription(1)).dispensed).to.equal(30n);
      const fills = await rx.getFills(1);
      expect(fills.map((f) => [f.batchId, f.quantity, f.pharmacy])).to.deep.equal([[1n, 20n, pharm.address], [1n, 10n, pharm.address]]);
      expect(fills[1].timestamp).to.equal(BigInt(await time.latest()));
    });

    it("refuses the wrong code, the wrong drug, too many units and an expired prescription, and moves nothing", async function () {
      const { rx, inv, pharm, c, expiresAt } = await loadFixture(withPrescription);
      await expect(inv.connect(pharm).dispensePrescribed(1, 5, 1, claim().secret, LEAF)).to.be.revertedWithCustomError(rx, "WrongClaim").withArgs(1);
      await expect(inv.connect(pharm).dispensePrescribed(2, 5, 1, c.secret, LEAF)).to.be.revertedWithCustomError(rx, "WrongDrug").withArgs(1, 2);
      await expect(inv.connect(pharm).dispensePrescribed(1, 31, 1, c.secret, LEAF)).to.be.revertedWithCustomError(rx, "OverPrescribed").withArgs(1, 30, 31);
      await expect(inv.connect(pharm).dispensePrescribed(1, 5, 9, c.secret, LEAF)).to.be.revertedWithCustomError(rx, "PrescriptionNotFound").withArgs(9);
      await time.increaseTo(expiresAt);
      await expect(inv.connect(pharm).dispensePrescribed(1, 5, 1, c.secret, LEAF)).to.be.revertedWithCustomError(rx, "PrescriptionExpired").withArgs(1, expiresAt);
      expect(await inv.getFacilityStock(pharm.address, 1)).to.equal(100n);
      expect((await rx.getPrescription(1)).dispensed).to.equal(0n);
    });

    it("only InventoryManager can record a fill", async function () {
      const { rx, stranger, c } = await loadFixture(withPrescription);
      await expect(rx.connect(stranger).recordFill(1, c.secret, 1, 1, stranger.address, LEAF)).to.be.revertedWithCustomError(rx, "CallerNotInventory").withArgs(stranger.address);
    });

    it("keeps every dispense rule, and needs the Prescriptions wiring", async function () {
      const { inv, registry, mfg, pharm, stranger, c } = await loadFixture(withPrescription);
      await expect(inv.connect(stranger).dispensePrescribed(1, 5, 1, c.secret, LEAF)).to.be.revertedWithCustomError(inv, "NotPharmacy");
      await inv.connect(mfg).flagRecall(1, "bad");
      await expect(inv.connect(pharm).dispensePrescribed(1, 5, 1, c.secret, LEAF)).to.be.revertedWithCustomError(inv, "BatchIsRecalled");

      const lone = await ethers.deployContract("InventoryManager", [await registry.getAddress(), stranger.address, ethers.ZeroAddress]);
      await lone.connect(stranger).updateStock(2, ethers.ZeroAddress, pharm.address, 10);
      await expect(lone.connect(pharm).dispensePrescribed(2, 1, 1, c.secret, LEAF)).to.be.revertedWithCustomError(lone, "PrescriptionsNotSet");
    });

    it("fills by scanned pack on a serialised batch", async function () {
      const { rx, inv, mfg, pharm, c } = await loadFixture(withPrescription);
      const packs = makeSerials(1, 10);
      await inv.connect(mfg).registerSerials(1, packs.root, 10, "bafkreilist");
      await expect(inv.connect(pharm).dispensePrescribed(1, 2, 1, c.secret, LEAF)).to.be.revertedWithCustomError(inv, "SerialsRequired");
      await inv.connect(pharm).dispenseSerialisedPrescribed(1, packs.secrets.slice(0, 3), packs.proofs.slice(0, 3), 1, c.secret, LEAF);
      expect((await rx.getPrescription(1)).dispensed).to.equal(3n);
      expect((await rx.getFills(1))[0].quantity).to.equal(3n);
      expect((await inv.getSerials(1)).used).to.equal(3n);
    });

    it("a refused prescription leaves the scanned pack codes unburnt", async function () {
      const { inv, mfg, pharm } = await loadFixture(withPrescription);
      const packs = makeSerials(1, 4);
      await inv.connect(mfg).registerSerials(1, packs.root, 4, "bafkreilist");
      await expect(inv.connect(pharm).dispenseSerialisedPrescribed(1, [packs.secrets[0]], [packs.proofs[0]], 1, claim().secret, LEAF)).to.be.reverted;
      expect((await inv.getSerials(1)).used).to.equal(0n);
    });
  });

  describe("prescription-only batches", function () {
    it("its manufacturer marks it, once, and then plain dispensing is refused", async function () {
      const { rx, inv, mfg, pharm, stranger, c } = await loadFixture(withPrescription);
      await expect(inv.connect(stranger).setPrescriptionOnly(1)).to.be.revertedWithCustomError(inv, "NotBatchManufacturer");
      await expect(inv.connect(mfg).setPrescriptionOnly(1)).to.emit(inv, "PrescriptionOnlySet").withArgs(1);
      expect(await inv.isPrescriptionOnly(1)).to.equal(true);
      await expect(inv.connect(mfg).setPrescriptionOnly(1)).to.be.revertedWithCustomError(inv, "AlreadyPrescriptionOnly").withArgs(1);

      await expect(inv.connect(pharm).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inv, "PrescriptionRequired").withArgs(1);
      await inv.connect(pharm).dispensePrescribed(1, 1, 1, c.secret, LEAF);
      expect((await rx.getPrescription(1)).dispensed).to.equal(1n);
      // Other batches are unaffected.
      await inv.connect(pharm).dispenseDrug(2, 1);
    });

    it("applies to serialised dispensing too", async function () {
      const { inv, mfg, pharm } = await loadFixture(deployFixture);
      const packs = makeSerials(1, 4);
      await inv.connect(mfg).registerSerials(1, packs.root, 4, "bafkreilist");
      await inv.connect(mfg).setPrescriptionOnly(1);
      await expect(inv.connect(pharm).dispenseSerialised(1, [packs.secrets[0]], [packs.proofs[0]])).to.be.revertedWithCustomError(inv, "PrescriptionRequired");
    });
  });

  describe("views", function () {
    it("unknown prescriptions revert", async function () {
      const { rx } = await loadFixture(deployFixture);
      await expect(rx.getPrescription(0)).to.be.revertedWithCustomError(rx, "PrescriptionNotFound").withArgs(0);
      await expect(rx.getFills(1)).to.be.revertedWithCustomError(rx, "PrescriptionNotFound").withArgs(1);
    });
  });
});
