// Deploys the MedTrace contracts and wires them together.
//
//   Local:    npx hardhat node          (terminal 1, leave running)
//             npm run deploy:local      (terminal 2)
//
//   Sepolia:  fill in .env, then
//             npm run deploy:sepolia
//
// Order matters. SupplyChain needs the registry's address, InventoryManager
// needs both, and then the registry and SupplyChain are told where the
// others live. This won't run until all three contracts exist.

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");

async function main() {
  const { ethers, network } = hre;
  const [deployer] = await ethers.getSigners();
  const balance = await ethers.provider.getBalance(deployer.address);

  console.log(`Network:  ${network.name}`);
  console.log(`Deployer: ${deployer.address}`);
  console.log(`Balance:  ${ethers.formatEther(balance)} ETH\n`);

  // 0. The gasless-call forwarder. Every contract trusts it, permanently
  //    (an immutable constructor argument), so it comes first.
  const forwarder = await ethers.deployContract("MedTraceForwarder");
  await forwarder.waitForDeployment();
  const forwarderAddr = await forwarder.getAddress();
  console.log(`Forwarder         ${forwarderAddr}`);

  // 1. Registry. Deployer becomes the admin.
  const registry = await ethers.deployContract("DrugRegistry", [deployer.address, forwarderAddr]);
  const registryReceipt = await registry.deploymentTransaction().wait();
  const registryAddr = await registry.getAddress();
  console.log(`DrugRegistry      ${registryAddr}`);

  // 2. SupplyChain reads the registry.
  const supplyChain = await ethers.deployContract("SupplyChain", [registryAddr, forwarderAddr]);
  await supplyChain.waitForDeployment();
  const supplyChainAddr = await supplyChain.getAddress();
  console.log(`SupplyChain       ${supplyChainAddr}`);

  // 3. InventoryManager reads both.
  const inventory = await ethers.deployContract("InventoryManager", [registryAddr, supplyChainAddr, forwarderAddr]);
  await inventory.waitForDeployment();
  const inventoryAddr = await inventory.getAddress();
  console.log(`InventoryManager  ${inventoryAddr}`);

  // 4. Prescriptions, with the anonymous-report verifier and the Poseidon
  //    hash library its report tree links against.
  const poseidon = await ethers.deployContract("PoseidonT3");
  await poseidon.waitForDeployment();
  const poseidonAddr = await poseidon.getAddress();
  const verifier = await ethers.deployContract("RecallReportVerifier");
  await verifier.waitForDeployment();
  const verifierAddr = await verifier.getAddress();
  console.log(`PoseidonT3        ${poseidonAddr}`);
  console.log(`ReportVerifier    ${verifierAddr}`);
  const prescriptions = await ethers.deployContract("Prescriptions", [registryAddr, verifierAddr, forwarderAddr], {
    libraries: { PoseidonT3: poseidonAddr },
  });
  await prescriptions.waitForDeployment();
  const prescriptionsAddr = await prescriptions.getAddress();
  console.log(`Prescriptions     ${prescriptionsAddr}`);

  // 5. The encrypted document vault and the cold-chain monitor.
  const vault = await ethers.deployContract("DocumentVault", [registryAddr, forwarderAddr]);
  await vault.waitForDeployment();
  const vaultAddr = await vault.getAddress();
  console.log(`DocumentVault     ${vaultAddr}`);
  const cold = await ethers.deployContract("ColdChain", [registryAddr, inventoryAddr, supplyChainAddr, forwarderAddr]);
  await cold.waitForDeployment();
  const coldAddr = await cold.getAddress();
  console.log(`ColdChain         ${coldAddr}`);

  // 6. Close the loop.
  await (await registry.setSupplyChain(supplyChainAddr)).wait();
  await (await registry.setInventoryManager(inventoryAddr)).wait();
  await (await supplyChain.setInventoryManager(inventoryAddr)).wait();
  await (await prescriptions.setInventoryManager(inventoryAddr)).wait();
  await (await inventory.setPrescriptions(prescriptionsAddr)).wait();
  await (await inventory.setColdChain(coldAddr)).wait();
  console.log("\nWired.");

  // 7. Manifest for the frontend.
  const { chainId } = await ethers.provider.getNetwork();
  const manifest = {
    network: network.name,
    chainId: Number(chainId),
    deployedAt: new Date().toISOString(),
    // The frontend reads events from this block onward, not from genesis.
    deployedBlock: registryReceipt.blockNumber,
    deployer: deployer.address,
    contracts: {
      DrugRegistry: registryAddr,
      SupplyChain: supplyChainAddr,
      InventoryManager: inventoryAddr,
      Prescriptions: prescriptionsAddr,
      RecallReportVerifier: verifierAddr,
      PoseidonT3: poseidonAddr,
      MedTraceForwarder: forwarderAddr,
      DocumentVault: vaultAddr,
      ColdChain: coldAddr,
    },
  };
  const out = path.join(__dirname, "..", "deployments", `${network.name}.json`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`Manifest written to deployments/${network.name}.json`);

  if (network.name === "sepolia") {
    console.log("\nVerify on Etherscan (wait ~1 minute first):");
    console.log(`  npx hardhat verify --network sepolia ${registryAddr} ${deployer.address} ${forwarderAddr}`);
    console.log(`  npx hardhat verify --network sepolia ${supplyChainAddr} ${registryAddr} ${forwarderAddr}`);
    console.log(`  npx hardhat verify --network sepolia ${inventoryAddr} ${registryAddr} ${supplyChainAddr} ${forwarderAddr}`);
    console.log(`  (libs.js: module.exports = { PoseidonT3: "${poseidonAddr}" };)`);
    console.log(`  npx hardhat verify --network sepolia --contract poseidon-solidity/PoseidonT3.sol:PoseidonT3 ${poseidonAddr}`);
    console.log(`  npx hardhat verify --network sepolia ${verifierAddr}`);
    console.log(`  npx hardhat verify --network sepolia --libraries libs.js ${prescriptionsAddr} ${registryAddr} ${verifierAddr} ${forwarderAddr}`);
    console.log(`  npx hardhat verify --network sepolia ${forwarderAddr}`);
    console.log(`  npx hardhat verify --network sepolia ${vaultAddr} ${registryAddr} ${forwarderAddr}`);
    console.log(`  npx hardhat verify --network sepolia ${coldAddr} ${registryAddr} ${inventoryAddr} ${supplyChainAddr} ${forwarderAddr}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
