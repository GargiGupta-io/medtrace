// Measured costs: one realistic run through every action a participant can
// take, on the real contracts wired exactly as scripts/deploy.js wires them,
// with the real forwarder. Records the gas each action used, the gas to
// deploy each contract, the extra gas a gasless (relayed) call costs, and how
// long a zero-knowledge report proof takes to generate.
//
//   npm run measure        (Hardhat's in-process chain; needs no .env)
//
// Writes docs/measurements/measurements.json. Gas is deterministic for a given input,
// so a rerun gives the same gas figures; proof times depend on the machine.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");
const { leafOf, proveReport, randomKey, KIND } = require("../test/helpers/zk");
const { makeSerials } = require("../test/helpers/serials");

const DAY = 86400;
const PROOF_RUNS = 10;
const role = (s) => ethers.id(s);
const FWD_TYPES = {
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
const SUMMARY_TYPES = {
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

const actions = [];
const deployments = {};

// Sends, waits, and records the gas under `name`.
async function measure(group, name, txPromise) {
  const tx = await txPromise;
  const receipt = await tx.wait();
  // Calldata size matters on a rollup, which pays to post it to Ethereum.
  actions.push({ group, action: name, gas: Number(receipt.gasUsed), calldataBytes: (tx.data.length - 2) / 2 });
  return receipt;
}

async function deploy(name, factoryOrName, args = []) {
  const factory = typeof factoryOrName === "string" ? await ethers.getContractFactory(factoryOrName) : factoryOrName;
  const c = await factory.deploy(...args);
  const receipt = await c.deploymentTransaction().wait();
  deployments[name] = Number(receipt.gasUsed);
  return c;
}

async function main() {
  const [admin, mfg, dist, pharm, doctor, reg, relayer, sensor, rivalPharm] = await ethers.getSigners();

  // ---- deploy, as scripts/deploy.js does
  const forwarder = await deploy("MedTraceForwarder", "MedTraceForwarder");
  const fwd = await forwarder.getAddress();
  const registry = await deploy("DrugRegistry", "DrugRegistry", [admin.address, fwd]);
  const supply = await deploy("SupplyChain", "SupplyChain", [await registry.getAddress(), fwd]);
  const inventory = await deploy("InventoryManager", "InventoryManager", [await registry.getAddress(), await supply.getAddress(), fwd]);
  const poseidon = await deploy("PoseidonT3", "PoseidonT3");
  const verifier = await deploy("RecallReportVerifier", "RecallReportVerifier");
  const rxFactory = await ethers.getContractFactory("Prescriptions", { libraries: { PoseidonT3: await poseidon.getAddress() } });
  const rx = await deploy("Prescriptions", rxFactory, [await registry.getAddress(), await verifier.getAddress(), fwd]);
  const vault = await deploy("DocumentVault", "DocumentVault", [await registry.getAddress(), fwd]);
  const cold = await deploy("ColdChain", "ColdChain", [await registry.getAddress(), await inventory.getAddress(), await supply.getAddress(), fwd]);
  await registry.setSupplyChain(await supply.getAddress());
  await registry.setInventoryManager(await inventory.getAddress());
  await supply.setInventoryManager(await inventory.getAddress());
  await rx.setInventoryManager(await inventory.getAddress());
  await inventory.setPrescriptions(await rx.getAddress());
  await inventory.setColdChain(await cold.getAddress());

  // ---- onboarding
  const people = [
    [mfg, "Demo Pharma", "MFG-1", "MANUFACTURER_ROLE"],
    [dist, "Demo Distributor", "DST-1", "DISTRIBUTOR_ROLE"],
    [pharm, "Demo Pharmacy", "PH-1", "PHARMACY_ROLE"],
    [rivalPharm, "Second Pharmacy", "PH-2", "PHARMACY_ROLE"],
    [doctor, "Demo Clinic", "DR-1", "PRESCRIBER_ROLE"],
    [reg, "Demo Regulator", "REG-1", "REGULATOR_ROLE"],
  ];
  for (const [i, [who, name, licence, r]] of people.entries()) {
    const tx = registry.connect(admin).registerParticipant(who.address, name, licence, role(r));
    if (i === 1) await measure("Onboarding", "Register a participant", tx);
    else await (await tx).wait();
  }

  // ---- batches
  const now = await time.latest();
  const cid = "bafkreigvdblqy2qngps5osmrm6l2j5edm5ccewcdoytgu7xfi5vnezjxly";
  const DRUG = "Insulin Glargine 100IU";
  // The first of anything writes fresh storage and costs more than every
  // later one, so the typical cost is measured on the second occurrence.
  await (await registry.connect(mfg).registerBatch(DRUG, "Insulin glargine 100 IU/ml", now - DAY, now + 300 * DAY, 10000, cid)).wait();
  await measure("Manufacturing", "Register a batch", registry.connect(mfg).registerBatch(DRUG, "Insulin glargine 100 IU/ml", now - DAY, now + 300 * DAY, 10000, cid));
  // Batch 3 carries per-pack codes, so it can only be dispensed pack by pack.
  await (await registry.connect(mfg).registerBatch(DRUG, "Insulin glargine 100 IU/ml", now - DAY, now + 300 * DAY, 1000, cid)).wait();
  const packs = makeSerials(3, 1000);
  await measure("Manufacturing", "Issue pack codes (any number of packs)", inventory.connect(mfg).registerSerials(3, packs.root, 1000, cid));

  // ---- custody
  await measure("Custody", "Dispatch a consignment", supply.connect(mfg).transferCustody(1, dist.address, 4000, "Plant to hub"));
  await measure("Custody", "Accept a consignment", supply.connect(dist).acceptConsignment(1));
  await (await supply.connect(dist).transferCustody(1, pharm.address, 1000, "Hub to pharmacy")).wait();
  await (await supply.connect(pharm).acceptConsignment(1)).wait();
  await (await supply.connect(dist).transferCustody(1, rivalPharm.address, 100, "Hub to second pharmacy")).wait();
  await measure("Custody", "Refuse a consignment", supply.connect(rivalPharm).rejectConsignment(1, "Seal broken"));
  await (await supply.connect(dist).transferCustody(1, rivalPharm.address, 100, "Hub to second pharmacy")).wait();
  await measure("Custody", "Cancel a consignment in transit", supply.connect(dist).cancelTransfer(1, rivalPharm.address));

  // ---- dispensing
  await measure("Dispensing", "Dispense (no prescription)", inventory.connect(pharm).dispenseDrug(1, 10));
  await (await supply.connect(mfg).transferCustody(3, pharm.address, 100, "Plant to pharmacy")).wait();
  await (await supply.connect(pharm).acceptConsignment(3)).wait();
  await measure("Dispensing", "Dispense 1 scanned pack", inventory.connect(pharm).dispenseSerialised(3, [packs.secrets[0]], [packs.proofs[0]]));
  await measure(
    "Dispensing",
    "Dispense 5 scanned packs",
    inventory.connect(pharm).dispenseSerialised(3, packs.secrets.slice(1, 6), packs.proofs.slice(1, 6)),
  );

  // ---- prescriptions and anonymous reports
  const patients = [];
  for (let i = 0; i < 3; i++) {
    const secret = ethers.hexlify(ethers.randomBytes(32));
    const tx = rx.connect(doctor).issuePrescription(DRUG, 30, (await time.latest()) + 30 * DAY, ethers.keccak256(secret));
    if (i === 1) await measure("Prescriptions", "Write a prescription", tx);
    else await (await tx).wait();
    patients.push({ rxId: i + 1, secret, key: randomKey() });
  }
  const leaves = [];
  for (const [i, p] of patients.entries()) {
    const leaf = leafOf(p.key, 1);
    const tx = inventory.connect(pharm).dispensePrescribed(1, 5, p.rxId, p.secret, leaf);
    if (i === 1) await measure("Prescriptions", "Fill a prescription (adds the patient's report leaf)", tx);
    else await (await tx).wait();
    leaves.push(leaf);
  }

  // ---- encrypted documents (the contract checks sizes, not the crypto, so
  // placeholder keys of the right shape cost the same gas as real ones)
  const pub = () => ethers.concat(["0x02", ethers.randomBytes(32)]);
  await measure("Documents", "Publish a document key", vault.connect(mfg).setEncryptionKey(pub()));
  await (await vault.connect(dist).setEncryptionKey(pub())).wait();
  await (await vault.connect(reg).setEncryptionKey(pub())).wait();
  const wrapped = () => ethers.hexlify(ethers.randomBytes(93));
  await measure(
    "Documents",
    "Attach an encrypted document (2 readers)",
    vault.connect(mfg).attachDocument(1, cid, ethers.keccak256("0x01"), "lab-report", [mfg.address, dist.address], [wrapped(), wrapped()]),
  );
  await measure("Documents", "Share a document with 1 more reader", vault.connect(mfg).shareDocument(1, [reg.address], [wrapped()]));

  // ---- cold chain (batch 2: the manufacturer's logger, a good hour, then a spike)
  await measure("Cold chain", "Set a batch's storage range", cold.connect(mfg).setRange(2, 200, 800));
  await measure("Cold chain", "Register a data logger", cold.connect(mfg).registerSensor(sensor.address, "Cold room logger"));
  const domain = { name: "MedTraceColdChain", version: "1", chainId: (await ethers.provider.getNetwork()).chainId, verifyingContract: await cold.getAddress() };
  const window = async (start, min, max) => {
    const s = { batchId: 2n, windowStart: BigInt(start), windowEnd: BigInt(start + 3600), minCentiC: min, maxCentiC: max, count: 60, readingsHash: ethers.keccak256(ethers.toUtf8Bytes(`${start}`)) };
    return cold.connect(relayer).submitReading(s, await sensor.signTypedData(domain, SUMMARY_TYPES, s));
  };
  const t0 = (await time.latest()) - 3 * 3600;
  await (await window(t0, 410, 520)).wait(); // the first window also creates the logger's record
  await measure("Cold chain", "Log an hour within range", window(t0 + 3600, 400, 530));
  await measure("Cold chain", "Log an excursion (puts the batch on hold)", window(t0 + 7200, 450, 1260));

  // ---- recall and unsafe stock
  await measure("Safety", "Place a hold", inventory.connect(reg).quarantineBatch(3, "Inspection"));
  await measure("Safety", "Recall a batch", inventory.connect(reg).flagRecall(1, "Demo recall"));
  await measure("Safety", "Return recalled stock to the manufacturer", supply.connect(dist).returnToManufacturer(1, 500, "Recall"));
  await measure("Safety", "Write off recalled stock", inventory.connect(pharm).destroyStock(1, 100, "Recall"));

  // A patient's report, proved the way the app proves it.
  const proofTimes = [];
  let report;
  for (let i = 0; i < PROOF_RUNS; i++) {
    const started = performance.now();
    report = await proveReport({ key: patients[0].key, batchId: 1, kind: KIND.REACTION, leaves, index: 0 });
    proofTimes.push(performance.now() - started);
  }
  await measure("Prescriptions", "Submit an anonymous report (proof checked on chain)", rx.connect(relayer).submitReport(1, KIND.REACTION, report.root, report.nullifier, report.a, report.b, report.c));

  // ---- the same call direct and relayed, for the gasless overhead
  const fdomain = { name: "MedTraceForwarder", version: "1", chainId: domain.chainId, verifyingContract: fwd };
  const relay = async (signer, contract, method, args) => {
    const req = {
      from: signer.address,
      to: await contract.getAddress(),
      value: 0n,
      gas: 1_500_000n,
      nonce: await forwarder.nonces(signer.address),
      deadline: (await time.latest()) + 3600,
      data: contract.interface.encodeFunctionData(method, args),
    };
    return forwarder.connect(relayer).execute({ ...req, signature: await signer.signTypedData(fdomain, FWD_TYPES, req) });
  };
  // Batches 1 and 2 are recalled or on hold by now, so use a fresh batch 4.
  await (await registry.connect(mfg).registerBatch(DRUG, "Insulin glargine 100 IU/ml", now - DAY, now + 300 * DAY, 10000, cid)).wait();
  await (await supply.connect(mfg).transferCustody(4, pharm.address, 100, "Plant to pharmacy")).wait();
  await (await supply.connect(pharm).acceptConsignment(4)).wait();
  await (await inventory.connect(pharm).dispenseDrug(4, 1)).wait(); // warm the same storage both ways
  const paid = await measure("Gasless", "Dispense, paid by the pharmacy", inventory.connect(pharm).dispenseDrug(4, 10));
  const relayed = await measure("Gasless", "Dispense, relayed (paid by the relayer)", relay(pharm, inventory, "dispenseDrug", [4, 10]));

  const sorted = [...proofTimes].sort((a, b) => a - b);
  const out = {
    measuredAt: new Date().toISOString(),
    how: "npm run measure: Hardhat in-process chain, contracts wired as scripts/deploy.js, the real forwarder",
    compiler: "solc 0.8.26, optimizer 200 runs, cancun",
    actions,
    deployments,
    deploymentTotal: Object.values(deployments).reduce((a, b) => a + b, 0),
    gaslessOverhead: Number(relayed.gasUsed) - Number(paid.gasUsed),
    proof: {
      runs: PROOF_RUNS,
      medianMs: Math.round(sorted[Math.floor(PROOF_RUNS / 2)]),
      minMs: Math.round(sorted[0]),
      maxMs: Math.round(sorted.at(-1)),
      note: "snarkjs groth16.fullProve in Node, witness + proof; the browser runs the same WebAssembly",
      machine: `${os.cpus()[0].model}, ${os.cpus().length} cores`,
    },
  };
  fs.mkdirSync(path.join(__dirname, "..", "docs", "measurements"), { recursive: true });
  fs.writeFileSync(path.join(__dirname, "..", "docs", "measurements", "measurements.json"), JSON.stringify(out, null, 2) + "\n");
  for (const a of actions) console.log(`${a.group.padEnd(14)} ${a.action.padEnd(58)} ${a.gas.toLocaleString("en-US").padStart(10)}`);
  console.log(`\nDeploy all: ${out.deploymentTotal.toLocaleString("en-US")} gas. Gasless overhead: ${out.gaslessOverhead.toLocaleString("en-US")} gas.`);
  console.log(`Proof: median ${out.proof.medianMs} ms over ${PROOF_RUNS} runs (${out.proof.minMs}–${out.proof.maxMs}).`);
}

// snarkjs keeps worker threads alive, so exit explicitly.
main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
