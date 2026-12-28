// Verifies every contract in deployments/<network>.json on its Etherscan
// explorer, naming each one exactly (MedTraceForwarder's bytecode matches
// OpenZeppelin's forwarder too, so Etherscan can't guess).
//
//   npm run verify:sepolia
//   npm run verify:base-sepolia      (the same Etherscan key, v2 API)
const hre = require("hardhat");
const fs = require("fs");
(async () => {
  const m = JSON.parse(fs.readFileSync(`deployments/${hre.network.name}.json`, "utf8"));
  const c = m.contracts;
  const jobs = [
    ["MedTraceForwarder", "contracts/MedTraceForwarder.sol:MedTraceForwarder", []],
    ["DrugRegistry", "contracts/DrugRegistry.sol:DrugRegistry", [m.deployer, c.MedTraceForwarder]],
    ["SupplyChain", "contracts/SupplyChain.sol:SupplyChain", [c.DrugRegistry, c.MedTraceForwarder]],
    ["InventoryManager", "contracts/InventoryManager.sol:InventoryManager", [c.DrugRegistry, c.SupplyChain, c.MedTraceForwarder]],
    ["PoseidonT3", "poseidon-solidity/PoseidonT3.sol:PoseidonT3", []],
    ["RecallReportVerifier", "contracts/zk/RecallReportVerifier.sol:RecallReportVerifier", []],
    ["Prescriptions", "contracts/Prescriptions.sol:Prescriptions", [c.DrugRegistry, c.RecallReportVerifier, c.MedTraceForwarder], { PoseidonT3: c.PoseidonT3 }],
    ["DocumentVault", "contracts/DocumentVault.sol:DocumentVault", [c.DrugRegistry, c.MedTraceForwarder]],
    ["ColdChain", "contracts/ColdChain.sol:ColdChain", [c.DrugRegistry, c.InventoryManager, c.SupplyChain, c.MedTraceForwarder]],
  ];
  for (const [name, contract, constructorArguments, libraries] of jobs) {
    try {
      await hre.run("verify:verify", { address: c[name], contract, constructorArguments, ...(libraries ? { libraries } : {}) });
      console.log(`OK   ${name}`);
    } catch (e) {
      const msg = String(e.message);
      console.log(/already verified/i.test(msg) ? `OK   ${name} (already verified)` : `FAIL ${name}: ${msg.split("\n").find((l) => l.trim()) }`);
    }
  }
})().finally(() => process.exit(0));

