import "dotenv/config";
import hardhatToolboxMochaEthers from "@nomicfoundation/hardhat-toolbox-mocha-ethers";
import { defineConfig } from "hardhat/config";

const deployerKey = process.env.PEAQ_DEPLOYER_PRIVATE_KEY;

export default defineConfig({
  plugins: [hardhatToolboxMochaEthers],
  solidity: {
    version: "0.8.24",
    // viaIR + optimizer: OpenZeppelin's pure-Solidity P-256 verifier needs them.
    settings: { evmVersion: "paris", viaIR: true, optimizer: { enabled: true, runs: 200 } },
  },
  networks: {
    agung: {
      type: "http",
      chainType: "l1",
      url: process.env.PEAQ_AGUNG_RPC_URL ?? "https://wss-async-agung.peaq.xyz",
      chainId: 9990,
      accounts: deployerKey ? [deployerKey] : [],
    },
  },
});
