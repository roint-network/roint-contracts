import { mkdirSync, writeFileSync } from "node:fs";
import { network } from "hardhat";

/**
 * Deploys the ROInt on-chain stack and records it in deployments/<chainId>.json:
 *  - NodeRegistry: node identity (chip P-256 key + owner) and two-signature transfers;
 *  - ROIntToken (tROINT): capped test reward;
 *  - RewardDistributor: cumulative Merkle claims; the only minter.
 * The deployer becomes admin (pause, cancel a pending root, change limits). The network
 * server's anchor wallet (ROINT_PUBLISHER_ADDRESS) publishes reward roots; it can't mint
 * directly, can't publish more than MAX_INCREASE per epoch, and its roots wait DELAY seconds.
 */
const PUBLISHER = process.env.ROINT_PUBLISHER_ADDRESS ?? "0xdfAeC4F07E5d89612464d74Babf88ddE216D4738";
const CAP_TOKENS = BigInt(process.env.ROINT_TOKEN_CAP ?? "1000000000");
const MAX_INCREASE_TOKENS = BigInt(process.env.ROINT_MAX_INCREASE ?? "1000000");
const DELAY_SECONDS = BigInt(process.env.ROINT_ROOT_DELAY_SECONDS ?? "600");

async function main() {
  const { ethers } = await network.connect();
  const [admin] = await ethers.getSigners();
  if (!admin) throw new Error("No deployer account is configured (PEAQ_DEPLOYER_PRIVATE_KEY).");
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  const unit = 10n ** 18n;
  console.log(`Deploying to chain ${chainId} from ${admin.address} (balance ${ethers.formatEther(await ethers.provider.getBalance(admin.address))})`);

  const registry = await ethers.deployContract("NodeRegistry", [admin.address]);
  await registry.waitForDeployment();
  console.log("NodeRegistry:", await registry.getAddress());

  const token = await ethers.deployContract("ROIntToken", [CAP_TOKENS * unit, admin.address]);
  await token.waitForDeployment();
  console.log("ROIntToken:", await token.getAddress());

  const distributor = await ethers.deployContract("RewardDistributor", [await token.getAddress(), admin.address, PUBLISHER, DELAY_SECONDS, MAX_INCREASE_TOKENS * unit]);
  await distributor.waitForDeployment();
  console.log("RewardDistributor:", await distributor.getAddress());

  const grant = await token.grantRole(await token.MINTER_ROLE(), await distributor.getAddress());
  await grant.wait();
  console.log("Granted MINTER_ROLE to the distributor:", grant.hash);

  const record = {
    chainId,
    deployedAt: new Date().toISOString(),
    admin: admin.address,
    publisher: PUBLISHER,
    contracts: {
      NodeRegistry: { address: await registry.getAddress(), tx: registry.deploymentTransaction()?.hash ?? null },
      ROIntToken: { address: await token.getAddress(), tx: token.deploymentTransaction()?.hash ?? null, cap: (CAP_TOKENS * unit).toString() },
      RewardDistributor: {
        address: await distributor.getAddress(),
        tx: distributor.deploymentTransaction()?.hash ?? null,
        delaySeconds: Number(DELAY_SECONDS),
        maxIncrease: (MAX_INCREASE_TOKENS * unit).toString(),
      },
    },
    minterGrantTx: grant.hash,
  };
  mkdirSync("deployments", { recursive: true });
  writeFileSync(`deployments/${chainId}.json`, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`Saved deployments/${chainId}.json`);
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
