const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const role = (s) => ethers.id(s);
const DAY = 86400;
const HOUR = 3600;
const C = (deg) => Math.round(deg * 100); // °C to hundredths
const TYPES = {
  Summary: [
    { name: "batchId", type: "uint256" },
    { name: "windowStart", type: "uint64" },
    { name: "windowEnd", type: "uint64" },
    { name: "minCentiC", type: "int16" },
    { name: "maxCentiC", type: "int16" },
    { name: "count", type: "uint32" },
    { name: "readingsHash", type: "bytes32" },
  ],
};

describe("ColdChain", function () {
  // The real registry, SupplyChain and InventoryManager, wired as deploy.js
  // does, plus ColdChain. Batch 1 is insulin, kept at 2–8 °C, of which the
  // distributor holds 100. `rival` is a distributor that never touched it.
  async function deployFixture() {
    const [admin, mfg, dist, rival, pharm, reg, relayer, forwarder] = await ethers.getSigners();
    const registry = await ethers.deployContract("DrugRegistry", [admin.address, ethers.ZeroAddress]);
    const supply = await ethers.deployContract("SupplyChain", [await registry.getAddress(), ethers.ZeroAddress]);
    const inventory = await ethers.deployContract("InventoryManager", [await registry.getAddress(), await supply.getAddress(), ethers.ZeroAddress]);
    await registry.setSupplyChain(await supply.getAddress());
    await registry.setInventoryManager(await inventory.getAddress());
    await supply.setInventoryManager(await inventory.getAddress());
    const cold = await ethers.deployContract("ColdChain", [await registry.getAddress(), await inventory.getAddress(), await supply.getAddress(), forwarder.address]);
    await inventory.setColdChain(await cold.getAddress());

    await registry.registerParticipant(mfg.address, "Biocon", "MFG-1", role("MANUFACTURER_ROLE"));
    await registry.registerParticipant(dist.address, "ColdLine", "DST-1", role("DISTRIBUTOR_ROLE"));
    await registry.registerParticipant(rival.address, "Rival", "DST-2", role("DISTRIBUTOR_ROLE"));
    await registry.registerParticipant(pharm.address, "Apollo", "PH-1", role("PHARMACY_ROLE"));
    await registry.registerParticipant(reg.address, "CDSCO", "REG-1", role("REGULATOR_ROLE"));
    const now = await time.latest();
    await registry.connect(mfg).registerBatch("Insulin Glargine", "Insulin glargine 100 IU/ml", now - DAY, now + 365 * DAY, 1000, "bafkreicert");
    await registry.connect(mfg).registerBatch("Paracetamol", "Paracetamol IP", now - DAY, now + 365 * DAY, 1000, "bafkreicert");
    await supply.connect(mfg).transferCustody(1, dist.address, 100, "Plant to cold store");
    await supply.connect(dist).acceptConsignment(1);
    await cold.connect(mfg).setRange(1, C(2), C(8));

    const sensor = ethers.Wallet.createRandom();
    const rivalSensor = ethers.Wallet.createRandom();
    await cold.connect(dist).registerSensor(sensor.address, "Truck 7 logger");
    await cold.connect(rival).registerSensor(rivalSensor.address, "Rival logger");

    const domain = { name: "MedTraceColdChain", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await cold.getAddress() };
    // A window ending now, an hour long, unless told otherwise.
    const summary = async (o = {}) => {
      const end = BigInt(await time.latest());
      return { batchId: 1n, windowStart: end - BigInt(HOUR), windowEnd: end, minCentiC: C(4), maxCentiC: C(6), count: 60, readingsHash: ethers.id("raw log"), ...o };
    };
    const sign = (wallet, s) => wallet.signTypedData(domain, TYPES, s);
    return { registry, supply, inventory, cold, admin, mfg, dist, rival, pharm, reg, relayer, forwarder, sensor, rivalSensor, domain, summary, sign };
  }

  describe("wiring", function () {
    it("rejects zero addresses", async function () {
      const f = await loadFixture(deployFixture);
      const factory = await ethers.getContractFactory("ColdChain");
      const [r, i, s] = [await f.registry.getAddress(), await f.inventory.getAddress(), await f.supply.getAddress()];
      for (const args of [[ethers.ZeroAddress, i, s], [r, ethers.ZeroAddress, s], [r, i, ethers.ZeroAddress]]) {
        await expect(factory.deploy(...args, f.forwarder.address)).to.be.revertedWithCustomError(factory, "ZeroAddress");
      }
    });

    it("lets the admin wire InventoryManager to it once", async function () {
      const { inventory, cold, dist } = await loadFixture(deployFixture);
      expect(await inventory.coldChain()).to.equal(await cold.getAddress());
      await expect(inventory.setColdChain(dist.address)).to.be.revertedWithCustomError(inventory, "AddressAlreadySet");
      await expect(inventory.connect(dist).setColdChain(dist.address)).to.be.revertedWithCustomError(inventory, "NotAdmin");
    });

    it("refuses a zero cold-chain address", async function () {
      const { registry, supply } = await loadFixture(deployFixture);
      const inv = await ethers.deployContract("InventoryManager", [await registry.getAddress(), await supply.getAddress(), ethers.ZeroAddress]);
      await expect(inv.setColdChain(ethers.ZeroAddress)).to.be.revertedWithCustomError(inv, "ZeroAddress");
      await expect(inv.setColdChain(supply)).to.emit(inv, "ColdChainSet").withArgs(await supply.getAddress());
    });
  });

  describe("ranges", function () {
    it("is set once, by the batch's manufacturer", async function () {
      const { cold, mfg, dist } = await loadFixture(deployFixture);
      const r = await cold.rangeOf(1);
      expect([r.minCentiC, r.maxCentiC, r.set]).to.deep.equal([200n, 800n, true]);
      await expect(cold.connect(mfg).setRange(1, 0, 100)).to.be.revertedWithCustomError(cold, "RangeAlreadySet").withArgs(1);
      await expect(cold.connect(dist).setRange(2, 0, 100)).to.be.revertedWithCustomError(cold, "NotBatchManufacturer").withArgs(2);
      await expect(cold.connect(mfg).setRange(3, 0, 100)).to.be.revertedWithCustomError(cold, "BatchNotFound").withArgs(3);
      await expect(cold.connect(mfg).setRange(2, 100, 100)).to.be.revertedWithCustomError(cold, "InvalidRange");
      await expect(cold.connect(mfg).setRange(2, C(-25), C(-15))).to.emit(cold, "RangeSet").withArgs(2, -2500, -1500);
    });

    it("refuses a manufacturer that has been revoked", async function () {
      const { registry, cold, mfg } = await loadFixture(deployFixture);
      await registry.revokeParticipant(mfg.address);
      await expect(cold.connect(mfg).setRange(2, 0, 100)).to.be.revertedWithCustomError(cold, "NotBatchManufacturer");
    });
  });

  describe("sensors", function () {
    it("registers to the caller and can be retired by its owner", async function () {
      const { cold, dist, rival, sensor } = await loadFixture(deployFixture);
      const info = await cold.sensorInfo(sensor.address);
      expect([info.owner, info.label, info.active]).to.deep.equal([dist.address, "Truck 7 logger", true]);
      await expect(cold.connect(rival).retireSensor(sensor.address)).to.be.revertedWithCustomError(cold, "NotSensorOwner");
      await expect(cold.connect(dist).retireSensor(sensor.address)).to.emit(cold, "SensorRetired").withArgs(sensor.address);
      expect((await cold.sensorInfo(sensor.address)).active).to.equal(false);
      await expect(cold.connect(dist).retireSensor(ethers.Wallet.createRandom().address)).to.be.revertedWithCustomError(cold, "UnknownSensor");
    });

    it("checks the owner, address, uniqueness and label", async function () {
      const { cold, dist, sensor, relayer } = await loadFixture(deployFixture);
      const fresh = ethers.Wallet.createRandom().address;
      await expect(cold.connect(relayer).registerSensor(fresh, "x")).to.be.revertedWithCustomError(cold, "NotActiveParticipant").withArgs(relayer.address);
      await expect(cold.connect(dist).registerSensor(ethers.ZeroAddress, "x")).to.be.revertedWithCustomError(cold, "ZeroAddress");
      await expect(cold.connect(dist).registerSensor(sensor.address, "x")).to.be.revertedWithCustomError(cold, "SensorAlreadyRegistered");
      await expect(cold.connect(dist).registerSensor(fresh, "x".repeat(33))).to.be.revertedWithCustomError(cold, "LabelTooLong");
      await cold.connect(dist).retireSensor(sensor.address);
      await expect(cold.connect(dist).registerSensor(sensor.address, "again")).to.be.revertedWithCustomError(cold, "SensorAlreadyRegistered");
    });
  });

  describe("readings", function () {
    it("records an in-range window from anyone carrying it", async function () {
      const { cold, inventory, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary();
      await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s)))
        .to.emit(cold, "ReadingRecorded")
        .withArgs(1, sensor.address, s.windowStart, s.windowEnd, s.minCentiC, s.maxCentiC, 60, s.readingsHash)
        .and.not.to.emit(cold, "ExcursionDetected");
      expect(await cold.readingCount(1)).to.equal(1n);
      expect(await cold.excursionCount(1)).to.equal(0n);
      expect(await cold.lastWindowEnd(sensor.address, 1)).to.equal(s.windowEnd);
      expect(await inventory.isQuarantined(1)).to.equal(false);
    });

    it("puts the batch on hold on an excursion, which only a regulator can lift", async function () {
      const { cold, inventory, mfg, reg, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary({ maxCentiC: C(11.4) });
      await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s)))
        .to.emit(cold, "ExcursionDetected")
        .withArgs(1, sensor.address, s.minCentiC, s.maxCentiC, s.windowStart, s.windowEnd)
        .and.to.emit(inventory, "BatchQuarantined");
      expect(await inventory.isQuarantined(1)).to.equal(true);
      expect(await cold.excursionCount(1)).to.equal(1n);
      await expect(inventory.connect(mfg).releaseQuarantine(1)).to.be.revertedWithCustomError(inventory, "NotAuthorisedToQuarantine");
      await inventory.connect(reg).releaseQuarantine(1);
      expect(await inventory.isQuarantined(1)).to.equal(false);
    });

    it("counts a too-cold window as an excursion too, and keeps recording while on hold", async function () {
      const { cold, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const first = await summary({ minCentiC: C(-1) });
      await cold.connect(relayer).submitReading(first, await sign(sensor, first));
      await time.increase(HOUR);
      const second = await summary({ windowStart: first.windowEnd, minCentiC: C(-2) });
      await expect(cold.connect(relayer).submitReading(second, await sign(sensor, second))).to.emit(cold, "ExcursionDetected");
      expect(await cold.excursionCount(1)).to.equal(2n);
      expect(await cold.readingCount(1)).to.equal(2n);
    });

    it("still records an excursion on a recalled batch", async function () {
      const { cold, inventory, reg, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      await inventory.connect(reg).flagRecall(1, "unrelated");
      const s = await summary({ maxCentiC: C(30) });
      await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s))).to.emit(cold, "ExcursionDetected");
      expect(await inventory.isRecalled(1)).to.equal(true);
    });

    it("works while the network is paused", async function () {
      const { registry, cold, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      await registry.pause("drill");
      const s = await summary({ maxCentiC: C(12) });
      await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s))).to.emit(cold, "ExcursionDetected");
    });

    it("rejects a forged, unregistered or retired signer", async function () {
      const { cold, dist, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary();
      const stranger = ethers.Wallet.createRandom();
      await expect(cold.connect(relayer).submitReading(s, await sign(stranger, s))).to.be.revertedWithCustomError(cold, "UnknownSensor").withArgs(stranger.address);
      // Signed over different numbers: recovers someone else.
      const sig = await sign(sensor, s);
      await expect(cold.connect(relayer).submitReading({ ...s, maxCentiC: C(5) }, sig)).to.be.revertedWithCustomError(cold, "UnknownSensor");
      await expect(cold.connect(relayer).submitReading(s, "0x1234")).to.be.revertedWithCustomError(cold, "UnknownSensor");
      await cold.connect(dist).retireSensor(sensor.address);
      await expect(cold.connect(relayer).submitReading(s, sig)).to.be.revertedWithCustomError(cold, "UnknownSensor").withArgs(sensor.address);
    });

    it("needs a range on the batch", async function () {
      const { cold, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary({ batchId: 2n });
      await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s))).to.be.revertedWithCustomError(cold, "RangeNotSet").withArgs(2);
    });

    it("rejects a malformed window", async function () {
      const { cold, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const now = BigInt(await time.latest());
      for (const bad of [
        { windowStart: now + 10n, windowEnd: now },
        { windowStart: now, windowEnd: now + 600n },
        { count: 0 },
        { minCentiC: C(7), maxCentiC: C(5) },
      ]) {
        const s = await summary(bad);
        await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s))).to.be.revertedWithCustomError(cold, "InvalidWindow");
      }
      const edge = await summary({ windowStart: now, windowEnd: now + 299n });
      await expect(cold.connect(relayer).submitReading(edge, await sign(sensor, edge))).to.emit(cold, "ReadingRecorded");
    });

    it("refuses an overlapping or replayed window", async function () {
      const { cold, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary();
      const sig = await sign(sensor, s);
      await cold.connect(relayer).submitReading(s, sig);
      await expect(cold.connect(relayer).submitReading(s, sig)).to.be.revertedWithCustomError(cold, "WindowOverlaps").withArgs(s.windowEnd);
      const next = await summary({ windowStart: s.windowEnd, windowEnd: s.windowEnd });
      await expect(cold.connect(relayer).submitReading(next, await sign(sensor, next))).to.emit(cold, "ReadingRecorded");
    });

    it("won't let a participant with no stake in the batch put it on hold", async function () {
      const { cold, inventory, relayer, rival, rivalSensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary({ maxCentiC: C(40) });
      await expect(cold.connect(relayer).submitReading(s, await sign(rivalSensor, s)))
        .to.be.revertedWithCustomError(cold, "NoStake")
        .withArgs(rival.address, 1);
      expect(await inventory.isQuarantined(1)).to.equal(false);
    });

    it("counts the manufacturer and an incoming consignment as a stake", async function () {
      const { cold, supply, mfg, pharm, dist, relayer, summary, sign } = await loadFixture(deployFixture);
      const mfgSensor = ethers.Wallet.createRandom();
      await cold.connect(mfg).registerSensor(mfgSensor.address, "Plant freezer");
      const a = await summary();
      await expect(cold.connect(relayer).submitReading(a, await sign(mfgSensor, a))).to.emit(cold, "ReadingRecorded");

      const pharmSensor = ethers.Wallet.createRandom();
      await cold.connect(pharm).registerSensor(pharmSensor.address, "Pharmacy fridge");
      const b = await summary();
      await expect(cold.connect(relayer).submitReading(b, await sign(pharmSensor, b))).to.be.revertedWithCustomError(cold, "NoStake");
      await supply.connect(dist).transferCustody(1, pharm.address, 10, "Cold store to pharmacy");
      await expect(cold.connect(relayer).submitReading(b, await sign(pharmSensor, b))).to.emit(cold, "ReadingRecorded");
    });

    it("refuses a sensor whose owner was revoked", async function () {
      const { registry, cold, dist, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      await registry.revokeParticipant(dist.address);
      const s = await summary();
      await expect(cold.connect(relayer).submitReading(s, await sign(sensor, s))).to.be.revertedWithCustomError(cold, "NotActiveParticipant").withArgs(dist.address);
    });

    it("exposes the digest a sensor signs", async function () {
      const { cold, domain, summary } = await loadFixture(deployFixture);
      const s = await summary();
      expect(await cold.summaryDigest(s)).to.equal(ethers.TypedDataEncoder.hash(domain, TYPES, s));
    });

    it("costs little enough to log hourly", async function () {
      const { cold, relayer, sensor, summary, sign } = await loadFixture(deployFixture);
      const s = await summary();
      const gas = (await (await cold.connect(relayer).submitReading(s, await sign(sensor, s))).wait()).gasUsed;
      const hot = await summary({ windowStart: s.windowEnd, maxCentiC: C(9) });
      const hotGas = (await (await cold.connect(relayer).submitReading(hot, await sign(sensor, hot))).wait()).gasUsed;
      console.log(`      reading: ${gas} gas, excursion with hold: ${hotGas} gas`);
      expect(gas).to.be.below(120_000n);
      expect(hotGas).to.be.below(250_000n);
    });
  });

  describe("through the forwarder", function () {
    it("takes the appended signer as the caller", async function () {
      const { cold, dist, forwarder } = await loadFixture(deployFixture);
      const fresh = ethers.Wallet.createRandom().address;
      const data = cold.interface.encodeFunctionData("registerSensor", [fresh, "Via relayer"]) + dist.address.slice(2);
      await expect(forwarder.sendTransaction({ to: await cold.getAddress(), data })).to.emit(cold, "SensorRegistered").withArgs(fresh, dist.address, "Via relayer");
    });
  });
});
