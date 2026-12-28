// End-to-end: the three real contracts deployed and wired exactly like
// scripts/deploy.js, driven through a batch's whole life. This is where the
// contracts meet for the first time, so it catches behaviour mismatches the
// per-contract unit tests (which use mocks) cannot.
//
// Each test maps to a measurable outcome in synopsis section 10.3.
// It skips itself until all three contracts exist.

const { expect } = require("chai");
const hre = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const { ethers } = hre;
const { makeSerials } = require("../helpers/serials");
const { deployPrescriptions, LEAF } = require("../helpers/zk");
const role = (name) => ethers.id(name);
const DAY = 86400;

async function system() {
  const [admin, mfg, dist1, dist2, pharm, reg, stranger] = await ethers.getSigners();
  const registry = await ethers.deployContract("DrugRegistry", [admin.address, ethers.ZeroAddress]);
  const supply = await ethers.deployContract("SupplyChain", [await registry.getAddress(), ethers.ZeroAddress]);
  const inventory = await ethers.deployContract("InventoryManager", [await registry.getAddress(), await supply.getAddress(), ethers.ZeroAddress]);
  await registry.setSupplyChain(await supply.getAddress());
  await registry.setInventoryManager(await inventory.getAddress());
  await supply.setInventoryManager(await inventory.getAddress());

  await registry.registerParticipant(mfg.address, "Cipla Ltd", "MFG-1", role("MANUFACTURER_ROLE"));
  await registry.registerParticipant(dist1.address, "MedLine", "DST-1", role("DISTRIBUTOR_ROLE"));
  await registry.registerParticipant(dist2.address, "Apex", "DST-2", role("DISTRIBUTOR_ROLE"));
  await registry.registerParticipant(pharm.address, "Apollo", "PH-1", role("PHARMACY_ROLE"));
  await registry.registerParticipant(reg.address, "CDSCO", "REG-1", role("REGULATOR_ROLE"));

  const now = await time.latest();
  await registry.connect(mfg).registerBatch("Paracetamol 500mg", "Paracetamol IP", now - DAY, now + 365 * DAY, 10000, "bafkreicert");
  return { registry, supply, inventory, admin, mfg, dist1, dist2, pharm, reg, stranger };
}

const hop = async (supply, from, to, quantity) => {
  await supply.connect(from).transferCustody(1, to.address, quantity, "route");
  await supply.connect(to).acceptConsignment(1);
};

describe("Integration: full batch lifecycle", function () {
  before(async function () {
    for (const name of ["DrugRegistry", "SupplyChain", "InventoryManager"]) {
      if (!(await hre.artifacts.artifactExists(name))) this.skip();
    }
  });

  it("outcome 1: registered, three custody hops, dispensed, full provenance in one query", async function () {
    const { supply, inventory, mfg, dist1, dist2, pharm } = await loadFixture(system);
    await hop(supply, mfg, dist1, 1000);
    await hop(supply, dist1, dist2, 600);
    await hop(supply, dist2, pharm, 200);
    await inventory.connect(pharm).dispenseDrug(1, 50);

    const trail = [...(await supply.getCustodyHistory(1))];
    expect(trail.map((r) => r.to)).to.deep.equal([mfg.address, dist1.address, dist2.address, pharm.address]);
    expect(trail[0].from).to.equal(ethers.ZeroAddress);
    expect(await inventory.getFacilityStock(pharm.address, 1)).to.equal(150);
    expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(9000);
  });

  it("outcome 2: an expired batch is rejected on transfer and on dispensing", async function () {
    const { supply, inventory, mfg, pharm } = await loadFixture(system);
    await hop(supply, mfg, pharm, 100);
    await time.increase(366 * DAY);
    await expect(supply.connect(mfg).transferCustody(1, pharm.address, 1, "x")).to.be.revertedWithCustomError(supply, "BatchIsExpired");
    await expect(inventory.connect(pharm).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inventory, "BatchIsExpired");
  });

  it("outcome 2+3: a recall freezes transfer, acceptance and dispensing in the same block", async function () {
    const { registry, supply, inventory, mfg, dist1, pharm, reg } = await loadFixture(system);
    await hop(supply, mfg, pharm, 100);
    await supply.connect(mfg).transferCustody(1, dist1.address, 500, "in transit");
    await inventory.connect(reg).flagRecall(1, "contamination");

    await expect(supply.connect(mfg).transferCustody(1, pharm.address, 1, "x")).to.be.revertedWithCustomError(supply, "BatchIsRecalled");
    await expect(supply.connect(dist1).acceptConsignment(1)).to.be.revertedWithCustomError(supply, "BatchIsRecalled");
    await expect(inventory.connect(pharm).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inventory, "BatchIsRecalled");
    expect((await registry.getBatchDetails(1)).status).to.equal(1); // Recalled
  });

  it("outcome 3: a recall returns every holder, including stock in transit", async function () {
    const { supply, inventory, mfg, dist1, pharm, reg } = await loadFixture(system);
    await hop(supply, mfg, pharm, 100);
    await supply.connect(mfg).transferCustody(1, dist1.address, 500, "in transit");
    await inventory.connect(mfg).flagRecall(1, "defect");
    expect([...(await inventory.getAffectedHolders(1))]).to.have.members([mfg.address, pharm.address, await supply.getAddress()]);
  });

  it("recalled stock can still be returned to the manufacturer", async function () {
    const { supply, inventory, mfg, dist1, reg } = await loadFixture(system);
    await supply.connect(mfg).transferCustody(1, dist1.address, 500, "in transit");
    await inventory.connect(reg).flagRecall(1, "defect");
    await supply.connect(dist1).rejectConsignment(1, "recalled");
    expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(10000);
  });

  it("outcome 4: an unregistered batch ID fails verification", async function () {
    const { registry } = await loadFixture(system);
    await expect(registry.getBatchDetails(999)).to.be.revertedWithCustomError(registry, "BatchNotFound").withArgs(999);
  });

  it("only the right roles can act across contracts", async function () {
    const { registry, supply, inventory, mfg, dist1, pharm, stranger } = await loadFixture(system);
    await hop(supply, mfg, pharm, 100);
    await expect(registry.connect(dist1).registerBatch("X", "x", 1, 2e9, 1, "Qm")).to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
    await expect(supply.connect(pharm).transferCustody(1, dist1.address, 1, "x")).to.be.revertedWithCustomError(supply, "InvalidRoute");
    await expect(inventory.connect(dist1).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inventory, "NotPharmacy");
    await expect(inventory.connect(stranger).flagRecall(1, "x")).to.be.revertedWithCustomError(inventory, "NotAuthorisedToRecall");
  });
  describe("v2: revocation while stock is moving", function () {
    it("a pharmacy revoked after dispatch can't accept; the sender cancels and gets the units back", async function () {
      const { registry, supply, inventory, mfg, pharm } = await loadFixture(system);
      await supply.connect(mfg).transferCustody(1, pharm.address, 300, "Pune");
      await registry.revokeParticipant(pharm.address);

      await expect(supply.connect(pharm).acceptConsignment(1))
        .to.be.revertedWithCustomError(supply, "NotRegistered")
        .withArgs(pharm.address);

      await supply.connect(mfg).cancelTransfer(1, pharm.address);
      expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(10000);
      expect(await inventory.getFacilityStock(pharm.address, 1)).to.equal(0);
    });

    it("a distributor moved to regulator after dispatch can't accept the stock", async function () {
      const { registry, supply, mfg, dist1 } = await loadFixture(system);
      await supply.connect(mfg).transferCustody(1, dist1.address, 100, "Mumbai");
      await registry.assignRole(dist1.address, role("REGULATOR_ROLE"));

      await expect(supply.connect(dist1).acceptConsignment(1))
        .to.be.revertedWithCustomError(supply, "InvalidRoute")
        .withArgs(role("MANUFACTURER_ROLE"), role("REGULATOR_ROLE"));
    });

    it("a distributor moved to pharmacy after dispatch can still accept", async function () {
      const { registry, supply, inventory, mfg, dist1 } = await loadFixture(system);
      await supply.connect(mfg).transferCustody(1, dist1.address, 100, "Mumbai");
      await registry.assignRole(dist1.address, role("PHARMACY_ROLE"));
      await supply.connect(dist1).acceptConsignment(1);
      expect(await inventory.getFacilityStock(dist1.address, 1)).to.equal(100);
    });

    it("a revoked manufacturer can't recall its own batch, but a regulator still can", async function () {
      const { registry, inventory, mfg, reg } = await loadFixture(system);
      await registry.revokeParticipant(mfg.address);
      await expect(inventory.connect(mfg).flagRecall(1, "late notice"))
        .to.be.revertedWithCustomError(inventory, "NotAuthorisedToRecall")
        .withArgs(mfg.address);
      await inventory.connect(reg).flagRecall(1, "regulator action");
      expect(await inventory.isRecalled(1)).to.equal(true);
    });

    it("an admin can't bypass the registry by granting a role directly", async function () {
      const { registry, stranger } = await loadFixture(system);
      await expect(registry.grantRole(role("PHARMACY_ROLE"), stranger.address)).to.be.revertedWithCustomError(
        registry,
        "RoleManagedByRegistry"
      );
      expect(await registry.isRegistered(stranger.address)).to.equal(false);
    });
  });

  describe("v2: a recall from first suspicion to the last unit", function () {
    it("quarantine, escalate to recall, then return and destroy until nothing is unaccounted for", async function () {
      const { registry, supply, inventory, mfg, dist1, pharm, reg } = await loadFixture(system);
      await hop(supply, mfg, dist1, 4000);
      await hop(supply, dist1, pharm, 500);
      await inventory.connect(pharm).dispenseDrug(1, 20);

      // Suspicion: the regulator quarantines. Nothing moves, nothing is dispensed.
      await inventory.connect(reg).quarantineBatch(1, "Complaint: discoloured tablets");
      expect((await registry.getBatchDetails(1)).status).to.equal(2);
      await expect(inventory.connect(pharm).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inventory, "BatchIsQuarantined");
      await expect(supply.connect(dist1).transferCustody(1, pharm.address, 1, "x")).to.be.revertedWithCustomError(supply, "BatchIsQuarantined");
      // The manufacturer can't lift the regulator's hold.
      await expect(inventory.connect(mfg).releaseQuarantine(1)).to.be.revertedWithCustomError(inventory, "NotAuthorisedToQuarantine");

      // Confirmed: escalate to a recall. It can never be undone.
      await inventory.connect(mfg).flagRecall(1, "Confirmed contamination");
      expect((await registry.getBatchDetails(1)).status).to.equal(1);
      await expect(inventory.connect(reg).releaseQuarantine(1)).to.be.revertedWithCustomError(inventory, "NotQuarantined");

      // Clean-up: the pharmacy sends some back and destroys the rest; the
      // distributor, revoked meanwhile, still returns everything it holds.
      await supply.connect(pharm).returnToManufacturer(1, 200, "Recall return");
      await inventory.connect(pharm).destroyStock(1, 280, "Incinerated on site");
      await registry.revokeParticipant(dist1.address);
      await supply.connect(dist1).returnToManufacturer(1, 3500, "Recall return");
      expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(6000 + 200 + 3500);

      let progress = await inventory.getRecallProgress(1);
      expect(progress.dispensed).to.equal(20);
      expect(progress.destroyed).to.equal(280);
      expect(progress.outstanding).to.equal(9700);

      // The manufacturer destroys everything that came home.
      await inventory.connect(mfg).destroyStock(1, 9700, "Destroyed under regulator supervision");
      progress = await inventory.getRecallProgress(1);
      expect(progress.produced).to.equal(10000);
      expect(progress.outstanding).to.equal(0);
      expect([...(await inventory.getAffectedHolders(1))]).to.deep.equal([]);
      expect((await inventory.getDestructionLog(1)).length).to.equal(2);
    });

    it("a manufacturer's own quarantine can be released and stock flows again", async function () {
      const { registry, supply, inventory, mfg, pharm } = await loadFixture(system);
      await inventory.connect(mfg).quarantineBatch(1, "Retesting a sample");
      await inventory.connect(mfg).releaseQuarantine(1);
      expect((await registry.getBatchDetails(1)).status).to.equal(0);
      await hop(supply, mfg, pharm, 10);
      await inventory.connect(pharm).dispenseDrug(1, 1);
    });
  });

  describe("v2: emergency pause", function () {
    it("a regulator's pause freezes the network; safety actions still work; an admin resumes it", async function () {
      const { registry, supply, inventory, admin, mfg, dist1, pharm, reg } = await loadFixture(system);
      await hop(supply, mfg, pharm, 300);
      await supply.connect(mfg).transferCustody(1, dist1.address, 500, "route");

      await registry.connect(reg).pause("Suspected key compromise at a distributor");

      const now = await time.latest();
      await expect(registry.connect(mfg).registerBatch("X", "Y", now - DAY, now + 90 * DAY, 1, "bafkreicert"))
        .to.be.revertedWithCustomError(registry, "Paused");
      await expect(supply.connect(mfg).transferCustody(1, pharm.address, 1, "x")).to.be.revertedWithCustomError(supply, "Paused");
      await expect(supply.connect(dist1).acceptConsignment(1)).to.be.revertedWithCustomError(supply, "Paused");
      await expect(inventory.connect(pharm).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inventory, "Paused");

      // The point of pausing: deal with the problem while nothing moves.
      await registry.revokeParticipant(dist1.address);
      await supply.connect(mfg).cancelTransfer(1, dist1.address);
      await inventory.connect(reg).quarantineBatch(1, "Checking the batch while paused");

      await expect(registry.connect(reg).unpause()).to.be.revertedWithCustomError(registry, "NotAuthorisedToPause");
      await expect(registry.connect(admin).unpause()).to.emit(registry, "SystemUnpaused");
      await inventory.connect(reg).releaseQuarantine(1);
      await inventory.connect(pharm).dispenseDrug(1, 1);
      expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(9700);
    });

    it("a new admin joins only by accepting an invitation", async function () {
      const { registry, stranger } = await loadFixture(system);
      await expect(registry.grantRole(ethers.ZeroHash, stranger.address)).to.be.revertedWithCustomError(registry, "RoleManagedByRegistry");
      await registry.proposeAdmin(stranger.address);
      await registry.connect(stranger).acceptAdmin();
      await registry.connect(stranger).pause("Drill");
      expect(await registry.paused()).to.equal(true);
    });
  });

  describe("v2: abandoned consignments", function () {
    it("a consignment nobody answers for 30 days goes back, and escrow is empty again", async function () {
      const { supply, inventory, mfg, pharm, stranger } = await loadFixture(system);
      const escrow = await supply.getAddress();
      await supply.connect(mfg).transferCustody(1, pharm.address, 250, "route");
      expect([...(await inventory.getAffectedHolders(1))]).to.include(escrow);

      await time.increase(30 * DAY);
      await expect(supply.connect(pharm).acceptConsignment(1)).to.be.revertedWithCustomError(supply, "TransferHasLapsed");
      await supply.connect(stranger).expireTransfer(1, pharm.address);

      expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(10000);
      expect([...(await inventory.getAffectedHolders(1))]).to.not.include(escrow);
      // The lapse isn't a handoff, so the trail still has only the manufacture record.
      expect(await supply.getCustodyHistoryCount(1)).to.equal(1);
    });
  });

  describe("v2: recall reach and stranded stock", function () {
    it("holders plus pending recipients name everyone to contact in a recall", async function () {
      const { supply, inventory, mfg, dist1, dist2, pharm } = await loadFixture(system);
      const escrow = await supply.getAddress();
      await hop(supply, mfg, dist1, 1000);
      await supply.connect(dist1).transferCustody(1, pharm.address, 200, "route"); // on the road
      await supply.connect(mfg).transferCustody(1, dist2.address, 300, "route"); // on the road

      const holders = [...(await inventory.getAffectedHolders(1))];
      const pending = [...(await supply.getPendingRecipients(1))];
      const toContact = [...holders.filter((h) => h !== escrow), ...pending];
      expect(toContact).to.have.members([mfg.address, dist1.address, pharm.address, dist2.address]);
    });

    it("a revoked pharmacy's stock is recovered by the regulator; reinstated, it can trade again", async function () {
      const { registry, supply, inventory, mfg, dist1, pharm, reg } = await loadFixture(system);
      await hop(supply, mfg, dist1, 1000);
      await hop(supply, dist1, pharm, 400);
      await registry.revokeParticipant(pharm.address);

      // The pharmacy can no longer move or dispense its 400 units...
      await expect(inventory.connect(pharm).dispenseDrug(1, 1)).to.be.revertedWithCustomError(inventory, "NotPharmacy");
      // ...so the regulator sends them home.
      await supply.connect(reg).forceReturn(1, pharm.address, 400, "Licence suspended");
      expect(await inventory.getFacilityStock(pharm.address, 1)).to.equal(0);
      expect(await inventory.getFacilityStock(mfg.address, 1)).to.equal(9400);
      expect([...(await inventory.getAffectedHolders(1))]).to.not.include(pharm.address);
      const trail = [...(await supply.getCustodyHistory(1))];
      expect(trail.at(-1).location).to.equal("Licence suspended");

      // Licence restored: the same account is back in business.
      await registry.reinstateParticipant(pharm.address, role("PHARMACY_ROLE"));
      await hop(supply, dist1, pharm, 100);
      await inventory.connect(pharm).dispenseDrug(1, 10);
      expect(await inventory.getFacilityStock(pharm.address, 1)).to.equal(90);
    });
  });

  describe("v3: serialised packs", function () {
    it("a copied pack code is refused at a second pharmacy, naming the first", async function () {
      const { registry, supply, inventory, mfg, dist1, pharm, stranger } = await loadFixture(system);
      // A second pharmacy for the counterfeit to turn up at.
      await registry.registerParticipant(stranger.address, "Corner Chemist", "PH-2", role("PHARMACY_ROLE"));

      const packs = makeSerials(1, 20);
      await inventory.connect(mfg).registerSerials(1, packs.root, 20, "bafkreicommitments");
      await hop(supply, mfg, dist1, 40);
      await hop(supply, dist1, pharm, 20);
      await hop(supply, dist1, stranger, 20);

      await inventory.connect(pharm).dispenseSerialised(1, packs.secrets.slice(0, 3), packs.proofs.slice(0, 3));
      expect(await inventory.getFacilityStock(pharm.address, 1)).to.equal(17);

      await expect(inventory.connect(stranger).dispenseSerialised(1, [packs.secrets[1]], [packs.proofs[1]]))
        .to.be.revertedWithCustomError(inventory, "SerialAlreadyDispensed")
        .withArgs(1, packs.commitments[1], pharm.address, await time.latest());
      // The genuine, unused pack next to it is fine.
      await inventory.connect(stranger).dispenseSerialised(1, [packs.secrets[5]], [packs.proofs[5]]);

      // Recall progress still adds up with serial dispenses.
      const p = await inventory.getRecallProgress(1);
      expect(p.dispensed).to.equal(4);
    });
  });

  describe("v3: prescriptions", function () {
    async function withDoctor() {
      const f = await system();
      const [, , , , , , , doctor] = await ethers.getSigners();
      const rx = await deployPrescriptions(await f.registry.getAddress());
      await rx.setInventoryManager(await f.inventory.getAddress());
      await f.inventory.setPrescriptions(await rx.getAddress());
      await f.registry.registerParticipant(doctor.address, "Dr. Rao", "MCI-1", role("PRESCRIBER_ROLE"));
      return { ...f, rx, doctor };
    }

    it("prescribed, filled from one batch, then that batch is recalled: the patient's receipt shows it", async function () {
      const { supply, inventory, rx, mfg, dist1, pharm, reg, doctor } = await loadFixture(withDoctor);
      await inventory.connect(mfg).setPrescriptionOnly(1);
      await hop(supply, mfg, dist1, 500);
      await hop(supply, dist1, pharm, 100);

      const secret = ethers.hexlify(ethers.randomBytes(32));
      await rx.connect(doctor).issuePrescription("Paracetamol 500mg", 20, (await time.latest()) + 14 * DAY, ethers.keccak256(secret));
      await expect(inventory.connect(pharm).dispenseDrug(1, 20)).to.be.revertedWithCustomError(inventory, "PrescriptionRequired");
      await inventory.connect(pharm).dispensePrescribed(1, 20, 1, secret, LEAF);

      await inventory.connect(reg).flagRecall(1, "Impurity found");
      // What the patient's page does with only the prescription code:
      const fills = [...(await rx.getFills(1))];
      const affected = [];
      for (const f of fills) if (await inventory.isRecalled(f.batchId)) affected.push(f.batchId);
      expect(affected).to.deep.equal([1n]);
      expect((await rx.getPrescription(1)).dispensed).to.equal(20n);
    });

    it("a prescriber can't hold or receive stock", async function () {
      const { supply, mfg, doctor } = await loadFixture(withDoctor);
      await expect(supply.connect(mfg).transferCustody(1, doctor.address, 10, "route")).to.be.revertedWithCustomError(supply, "InvalidRoute");
    });
  });
});
