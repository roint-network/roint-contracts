import { expect } from "chai";
import hre from "hardhat";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { Signer } from "ethers";

const { ethers } = await hre.network.create();

// secp256r1 group order; OpenZeppelin P256 accepts only low-s signatures.
const N = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;

/** An ESP32-like device: a P-256 key whose node ID is sha256(0x04||x||y)[0:8]. */
function device() {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const jwk = publicKey.export({ format: "jwk" });
  const qx = `0x${Buffer.from(jwk.x!, "base64url").toString("hex")}`;
  const qy = `0x${Buffer.from(jwk.y!, "base64url").toString("hex")}`;
  const nodeId = `0x${createHash("sha256").update(Buffer.concat([Buffer.from([4]), Buffer.from(qx.slice(2), "hex"), Buffer.from(qy.slice(2), "hex")])).digest("hex").slice(0, 16)}`;
  const signChallenge = (challengeHex: string) => {
    const raw = sign("sha256", Buffer.from(`roint-node-challenge:${challengeHex}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
    let s = BigInt(`0x${raw.subarray(32).toString("hex")}`);
    if (s > N / 2n) s = N - s;
    return { r: `0x${raw.subarray(0, 32).toString("hex")}`, s: `0x${s.toString(16).padStart(64, "0")}` };
  };
  return { qx, qy, nodeId, signChallenge };
}

const ownership = (nodeId: string, challenge: string) => `ROInt.network node ownership\nNode: ${nodeId.slice(2)}\nChallenge: ${challenge.slice(2)}`;
const body = (nodeId: string, from: string, to: string, nonce: number) => `Node: ${nodeId.slice(2)}\nFrom: ${from.toLowerCase()}\nTo: ${to.toLowerCase()}\nNonce: ${nonce}`;

describe("NodeRegistry", function () {
  async function setup() {
    const [admin, owner, buyer, relayer, stranger] = await ethers.getSigners();
    const registry = await ethers.deployContract("NodeRegistry", [admin.address]);
    await registry.waitForDeployment();
    return { registry, admin, owner: owner!, buyer: buyer!, relayer: relayer!, stranger: stranger! };
  }

  async function claim(registry: Awaited<ReturnType<typeof setup>>["registry"], owner: Signer, dev = device(), challenge = `0x${randomBytes(32).toString("hex")}`) {
    const { r, s } = dev.signChallenge(challenge.slice(2));
    const ownerSignature = await owner.signMessage(ownership(dev.nodeId, challenge));
    return { dev, challenge, r, s, ownerSignature, args: [dev.nodeId, dev.qx, dev.qy, challenge, r, s, await owner.getAddress(), ownerSignature] as const };
  }

  it("builds the same ownership text the join flow signs", async function () {
    const { registry } = await setup();
    const dev = device();
    const challenge = `0x${"ab".repeat(32)}`;
    expect(await registry.ownershipMessage(dev.nodeId, challenge)).to.equal(ownership(dev.nodeId, challenge));
    expect(await registry.nodeIdOf(dev.qx, dev.qy)).to.equal(dev.nodeId);
  });

  it("registers a node from the chip's P-256 signature and the owner's wallet signature, relayed by anyone", async function () {
    const { registry, owner, relayer } = await setup();
    const { dev, challenge, args } = await claim(registry, owner);
    const tx = await registry.connect(relayer).registerNode(...args);
    const receipt = await tx.wait();
    await expect(tx).to.emit(registry, "NodeRegistered").withArgs(dev.nodeId, await owner.getAddress(), dev.qx, dev.qy, challenge);
    expect(await registry.ownerOf(dev.nodeId)).to.equal(await owner.getAddress());
    expect(await registry.nodeCount()).to.equal(1n);
    console.log(`      gas for registerNode (pure-Solidity P-256): ${receipt!.gasUsed}`);
  });

  it("rejects a forged device signature, a wrong owner, a mismatched key, and reused challenges", async function () {
    const { registry, owner, stranger } = await setup();
    const a = await claim(registry, owner);
    const other = device();
    const forged = other.signChallenge(a.challenge.slice(2));
    await expect(registry.registerNode(a.dev.nodeId, a.dev.qx, a.dev.qy, a.challenge, forged.r, forged.s, await owner.getAddress(), a.ownerSignature)).to.be.revertedWithCustomError(registry, "BadDeviceSignature");
    await expect(registry.registerNode(a.dev.nodeId, a.dev.qx, a.dev.qy, a.challenge, a.r, a.s, await stranger.getAddress(), a.ownerSignature)).to.be.revertedWithCustomError(registry, "BadOwnerSignature");
    await expect(registry.registerNode(other.nodeId, a.dev.qx, a.dev.qy, a.challenge, a.r, a.s, await owner.getAddress(), a.ownerSignature)).to.be.revertedWithCustomError(registry, "NodeIdMismatch");
    await registry.registerNode(...a.args);
    await expect(registry.registerNode(...a.args)).to.be.revertedWithCustomError(registry, "AlreadyRegistered");
    const b = await claim(registry, owner, device(), a.challenge);
    await expect(registry.registerNode(...b.args)).to.be.revertedWithCustomError(registry, "ChallengeAlreadyUsed");
  });

  it("rejects a high-s (malleable) device signature", async function () {
    const { registry, owner } = await setup();
    const a = await claim(registry, owner);
    const high = `0x${(N - BigInt(a.s)).toString(16).padStart(64, "0")}`;
    await expect(registry.registerNode(a.dev.nodeId, a.dev.qx, a.dev.qy, a.challenge, a.r, high, await owner.getAddress(), a.ownerSignature)).to.be.revertedWithCustomError(registry, "BadDeviceSignature");
  });

  it("transfers only with both the owner's and the recipient's signatures, once per nonce", async function () {
    const { registry, owner, buyer, stranger, relayer } = await setup();
    const { dev, args } = await claim(registry, owner);
    await registry.registerNode(...args);
    const from = await owner.getAddress(), to = await buyer.getAddress();
    const give = await owner.signMessage(`ROInt.network node transfer\n${body(dev.nodeId, from, to, 0)}`);
    const accept = await buyer.signMessage(`ROInt.network node transfer acceptance\n${body(dev.nodeId, from, to, 0)}`);
    const fake = await stranger.signMessage(`ROInt.network node transfer acceptance\n${body(dev.nodeId, from, to, 0)}`);
    await expect(registry.transferNode(dev.nodeId, to, give, fake)).to.be.revertedWithCustomError(registry, "BadRecipientSignature");
    await expect(registry.transferNode(dev.nodeId, to, accept, accept)).to.be.revertedWithCustomError(registry, "BadOwnerSignature");
    await expect(registry.connect(relayer).transferNode(dev.nodeId, to, give, accept)).to.emit(registry, "NodeTransferred").withArgs(dev.nodeId, from, to, 0);
    expect(await registry.ownerOf(dev.nodeId)).to.equal(to);
    // Replaying the same signatures fails: the nonce moved on and the owner changed.
    await expect(registry.transferNode(dev.nodeId, to, give, accept)).to.be.revertedWithCustomError(registry, "InvalidRecipient");
    expect((await registry.getNode(dev.nodeId)).transferNonce).to.equal(1n);
  });

  it("lets operators flag a revoked node, which then can't be transferred", async function () {
    const { registry, owner, buyer, stranger } = await setup();
    const { dev, args } = await claim(registry, owner);
    await registry.registerNode(...args);
    await expect(registry.connect(stranger).setRevoked(dev.nodeId, true)).to.be.revertedWithCustomError(registry, "AccessControlUnauthorizedAccount");
    await registry.setRevoked(dev.nodeId, true);
    const from = await owner.getAddress(), to = await buyer.getAddress();
    const give = await owner.signMessage(`ROInt.network node transfer\n${body(dev.nodeId, from, to, 0)}`);
    const accept = await buyer.signMessage(`ROInt.network node transfer acceptance\n${body(dev.nodeId, from, to, 0)}`);
    await expect(registry.transferNode(dev.nodeId, to, give, accept)).to.be.revertedWithCustomError(registry, "NodeIsRevoked");
  });
});
