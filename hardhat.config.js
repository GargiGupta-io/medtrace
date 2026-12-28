require("@nomicfoundation/hardhat-toolbox");
require("dotenv").config();

// Only needed for Sepolia. Local development needs none of these.
const { SEPOLIA_RPC_URL = "", BASE_SEPOLIA_RPC_URL = "https://sepolia.base.org", PRIVATE_KEY = "", ETHERSCAN_API_KEY = "" } = process.env;

/** @type import('hardhat/config').HardhatUserConfig */
module.exports = {
  solidity: {
    version: "0.8.26",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "cancun",
    },
  },
  networks: {
    hardhat: {},
    sepolia: {
      url: SEPOLIA_RPC_URL,
      accounts: PRIVATE_KEY ? [PRIVATE_KEY] : [],
      chainId: 11155111,
    },
    // Base Sepolia, an OP Stack rollup on Sepolia. The same deployer key; its
    // ETH comes over Base's bridge. Etherscan's v2 API key verifies here too.
    baseSepolia: {
      url: BASE_SEPOLIA_RPC_URL,
      accounts: PRIVATE_KEY ? [PRIVATE_KEY] : [],
      chainId: 84532,
    },
  },
  etherscan: {
    apiKey: ETHERSCAN_API_KEY,
  },
  gasReporter: {
    enabled: process.env.REPORT_GAS === "true",
  },
};
