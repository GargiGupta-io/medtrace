// Gasless calls end to end: every contract deployed with the real
// MedTraceForwarder, and a relayer with no role and no stake carrying
// participants' signed requests. Each contract must see the signer, never
// the relayer, as the caller.

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { loadFixture, time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { deployPrescriptions } = require("../helpers/zk");

const role = (s) => ethers.id(s);
const DAY = 86400;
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

async function system() {
  const [admin, mfg, dist, pharm, doctor, relayer, stranger] = await ethers.getSigners();
  const forwarder = await ethers.deployContract("MedTraceForwarder");
  const fwd = await forwarder.getAddress();
  const registry = await ethers.deployContract("DrugRegistry", [admin.address, fwd]);
  const supply = await ethers.deployContract("SupplyChain", [await registry.getAddress(), fwd]);
  const inventory = await ethers.deployContract("InventoryManager", [await registry.getAddress(), await supply.getAddress(), fwd]);
  const rx = await deployPrescriptions(await registry.getAddress(), fwd);
  const cold = await ethers.deployContract("ColdChain", [await registry.getAddress(), await inventory.getAddress(), await supply.getAddress(), fwd]);
  await registry.setSupplyChain(await supply.getAddress());
  await registry.setInventoryManager(await inventory.getAddress());
  await supply.setInventoryManager(await inventory.getAddress());
  await rx.setInventoryManager(await inventory.getAddress());
  await inventory.setPrescriptions(await rx.getAddress());
  await inventory.setColdChain(await cold.getAddress());

  const domain = { name: "MedTraceForwarder", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: fwd };
  // What the app does: the participant signs, the relayer submits.
  const request = async (signer, contract, method, args, o = {}) => {
    const req = {
      from: signer.address,
      to: await contract.getAddress(),
      value: 0n,
      gas: 1_500_000n,
      nonce: await forwarder.nonces(signer.address),
      deadline: (await time.latest()) + 3600,
      data: contract.interface.encodeFunctionData(method, args),
      ...o,
    };
    return { ...req, signature: await signer.signTypedData(domain, TYPES, req) };
  };
  const relay = async (...a) => forwarder.connect(relayer).execute(await request(...a));
  return { forwarder, registry, supply, inventory, rx, cold, admin, mfg, dist, pharm, doctor, relayer, stranger, request, relay };
}

describe("Integration: gasless calls through the forwarder", function () {
  it("runs a batch's life with the relayer paying, and every action credited to its signer", async function () {
    const { registry, supply, inventory, admin, mfg, dist, pharm, relayer, relay } = await loadFixture(system);
    // Even admin-only calls go through: AccessControl reads the signer too.
    await relay(admin, registry, "registerParticipant", [mfg.address, "Cipla", "MFG-1", role("MANUFACTURER_ROLE")]);
    await relay(admin, registry, "registerParticipant", [dist.address, "MedLine", "DST-1", role("DISTRIBUTOR_ROLE")]);
    await relay(admin, registry, "registerParticipant", [pharm.address, "Apollo", "PH-1", role("PHARMACY_ROLE")]);
    expect(await registry.isRegistered(mfg.address)).to.equal(true);

    const now = await time.latest();
    await expect(relay(mfg, registry, "registerBatch", ["Paracetamol", "Paracetamol IP", now - DAY, now + 365 * DAY, 1000, "bafkreicert"]))
      .to.emit(registry, "BatchRegistered")
      .withArgs(1, mfg.address, "Paracetamol", 1000, now + 365 * DAY);
    await relay(mfg, supply, "transferCustody", [1, dist.address, 400, "Plant to hub"]);
    await relay(dist, supply, "acceptConsignment", [1]);
    await relay(dist, supply, "transferCustody", [1, pharm.address, 100, "Hub to pharmacy"]);
    await relay(pharm, supply, "acceptConsignment", [1]);
    await expect(relay(pharm, inventory, "dispenseDrug", [1, 10])).to.emit(inventory, "DrugDispensed").withArgs(1, pharm.address, 10);

    const trail = [...(await supply.getCustodyHistory(1))].map((r) => r.to);
    expect(trail).to.deep.equal([mfg.address, dist.address, pharm.address]);
    expect(await inventory.getFacilityStock(pharm.address, 1)).to.equal(90n);
    // The relayer is nobody on the network.
    expect(await registry.isRegistered(relayer.address)).to.equal(false);
    expect(await inventory.getFacilityStock(relayer.address, 1)).to.equal(0n);
  });

  it("gives a forwarded call no more rights than its signer has", async function () {
    const { forwarder, registry, stranger, relay } = await loadFixture(system);
    const args = [stranger.address, "Me", "X", role("REGULATOR_ROLE")];
    // The forwarder doesn't pass the reason on, so the app simulates the
    // call as the signer first, which gives the real one.
    await expect(relay(stranger, registry, "registerParticipant", args)).to.be.revertedWithCustomError(forwarder, "FailedCall");
    await expect(registry.connect(stranger).registerParticipant.staticCall(...args))
      .to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount")
      .withArgs(stranger.address, ethers.ZeroHash);
    expect(await registry.isRegistered(stranger.address)).to.equal(false);
  });

  it("refuses a forged, replayed, altered or expired request", async function () {
    const { forwarder, registry, admin, stranger, relayer, request } = await loadFixture(system);
    const args = [stranger.address, "X", "X", role("PHARMACY_ROLE")];

    const forged = await request(stranger, registry, "registerParticipant", args, { from: admin.address });
    await expect(forwarder.connect(relayer).execute(forged)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderInvalidSigner");

    const good = await request(admin, registry, "registerParticipant", args);
    await forwarder.connect(relayer).execute(good);
    await expect(forwarder.connect(relayer).execute(good)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderInvalidSigner");

    const next = await request(admin, registry, "registerParticipant", [admin.address, "Y", "Y", role("PHARMACY_ROLE")]);
    const altered = { ...next, data: registry.interface.encodeFunctionData("registerParticipant", [relayer.address, "Y", "Y", role("REGULATOR_ROLE")]) };
    await expect(forwarder.connect(relayer).execute(altered)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderInvalidSigner");

    const late = await request(admin, registry, "registerParticipant", args, { deadline: (await time.latest()) - 1 });
    await expect(forwarder.connect(relayer).execute(late)).to.be.revertedWithCustomError(forwarder, "ERC2771ForwarderExpiredRequest");
  });

  it("carries prescriptions and cold-chain calls too", async function () {
    const { registry, rx, cold, mfg, doctor, relay } = await loadFixture(system);
    await registry.registerParticipant(doctor.address, "Dr Rao", "MCI-1", role("PRESCRIBER_ROLE"));
    await registry.registerParticipant(mfg.address, "Biocon", "MFG-2", role("MANUFACTURER_ROLE"));
    const now = await time.latest();
    await expect(relay(doctor, rx, "issuePrescription", ["Insulin", 3, now + 30 * DAY, ethers.id("claim")]))
      .to.emit(rx, "PrescriptionIssued")
      .withArgs(1, doctor.address, "Insulin", 3, now + 30 * DAY);
    await registry.connect(mfg).registerBatch("Insulin", "Insulin glargine", now - DAY, now + 365 * DAY, 100, "bafkreicert");
    await expect(relay(mfg, cold, "setRange", [1, 200, 800])).to.emit(cold, "RangeSet").withArgs(1, 200, 800);
  });

  it("trusts only its own forwarder", async function () {
    const { forwarder, registry, supply, inventory, rx, cold, relayer } = await loadFixture(system);
    for (const c of [registry, supply, inventory, rx, cold]) {
      expect(await c.isTrustedForwarder(await forwarder.getAddress())).to.equal(true);
      expect(await c.isTrustedForwarder(relayer.address)).to.equal(false);
    }
  });
});
