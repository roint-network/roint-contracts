import { expect } from "chai";
import hre from "hardhat";

const { ethers } = await hre.network.create();

const HOUR = 3600;
const TOKEN = 10n ** 18n;
const CAP = 1_000_000_000n * TOKEN;
const MAX_INCREASE = 1_000_000n * TOKEN;

/** OpenZeppelin StandardMerkleTree leaf and sorted-pair tree, as the network server builds it. */
function leaf(account: string, cumulative: bigint): string {
  const inner = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [account, cumulative]));
  return ethers.keccak256(inner);
}
function hashPair(a: string, b: string): string {
  return BigInt(a) < BigInt(b) ? ethers.keccak256(ethers.concat([a, b])) : ethers.keccak256(ethers.concat([b, a]));
}
function tree(entries: [string, bigint][]) {
  const leaves = entries.map(([account, amount]) => leaf(account, amount));
  const layers: string[][] = [leaves];
  while (layers.at(-1)!.length > 1) {
    const prev = layers.at(-1)!;
    const next: string[] = [];
    for (let i = 0; i < prev.length; i += 2) next.push(i + 1 < prev.length ? hashPair(prev[i]!, prev[i + 1]!) : prev[i]!);
    layers.push(next);
  }
  const root = layers.at(-1)![0]!;
  const proof = (index: number) => {
    const out: string[] = [];
    for (let level = 0; level < layers.length - 1; level += 1) {
      const sibling = index ^ 1;
      if (sibling < layers[level]!.length) out.push(layers[level]![sibling]!);
      index >>= 1;
    }
    return out;
  };
  const total = entries.reduce((sum, [, amount]) => sum + amount, 0n);
  return { root, proof, total };
}

async function increase(seconds: number) {
  await ethers.provider.send("evm_increaseTime", [seconds]);
  await ethers.provider.send("evm_mine", []);
}

describe("RewardDistributor", function () {
  async function setup() {
    const [admin, publisher, alice, bob, carol, stranger] = await ethers.getSigners();
    const token = await ethers.deployContract("ROIntToken", [CAP, admin!.address]);
    const distributor = await ethers.deployContract("RewardDistributor", [await token.getAddress(), admin!.address, publisher!.address, HOUR, MAX_INCREASE]);
    await token.connect(admin!).grantRole(await token.MINTER_ROLE(), await distributor.getAddress());
    return { token, distributor, admin: admin!, publisher: publisher!, alice: alice!, bob: bob!, carol: carol!, stranger: stranger! };
  }

  it("lets each account claim what it earned, once, after the delay", async function () {
    const { token, distributor, publisher, alice, bob, carol, stranger } = await setup();
    const entries: [string, bigint][] = [[alice.address, 5n * TOKEN], [bob.address, 7n * TOKEN], [carol.address, 1n * TOKEN]];
    const t = tree(entries);
    await distributor.connect(publisher).publish(1, t.root, t.total, ethers.ZeroHash);

    // Not claimable during the delay.
    await expect(distributor.claim(alice.address, 5n * TOKEN, t.proof(0))).to.be.revertedWithCustomError(distributor, "InvalidProof");
    await increase(HOUR);

    // Anyone can submit; the tokens go to the account in the proof.
    await expect(distributor.connect(stranger).claim(alice.address, 5n * TOKEN, t.proof(0)))
      .to.emit(distributor, "Claimed").withArgs(alice.address, 1, 5n * TOKEN, 5n * TOKEN);
    expect(await token.balanceOf(alice.address)).to.equal(5n * TOKEN);
    expect(await token.balanceOf(stranger.address)).to.equal(0n);

    await expect(distributor.claim(alice.address, 5n * TOKEN, t.proof(0))).to.be.revertedWithCustomError(distributor, "NothingToClaim");
    // A proof for one account can't be reused for another, or for a bigger amount.
    await expect(distributor.claim(stranger.address, 5n * TOKEN, t.proof(0))).to.be.revertedWithCustomError(distributor, "InvalidProof");
    await expect(distributor.claim(bob.address, 70n * TOKEN, t.proof(1))).to.be.revertedWithCustomError(distributor, "InvalidProof");
    await distributor.claim(carol.address, 1n * TOKEN, t.proof(2));
    expect(await distributor.totalClaimed()).to.equal(6n * TOKEN);
  });

  it("pays only the difference when totals grow in a later epoch", async function () {
    const { token, distributor, publisher, alice, bob } = await setup();
    const first = tree([[alice.address, 5n * TOKEN], [bob.address, 2n * TOKEN]]);
    await distributor.connect(publisher).publish(1, first.root, first.total, ethers.ZeroHash);
    await increase(HOUR);
    await distributor.claim(alice.address, 5n * TOKEN, first.proof(0));

    const second = tree([[alice.address, 8n * TOKEN], [bob.address, 2n * TOKEN]]);
    await distributor.connect(publisher).publish(2, second.root, second.total, ethers.ZeroHash);
    // Still the old root until the delay passes.
    await expect(distributor.claim(alice.address, 8n * TOKEN, second.proof(0))).to.be.revertedWithCustomError(distributor, "InvalidProof");
    await increase(HOUR);
    await distributor.claim(alice.address, 8n * TOKEN, second.proof(0));
    expect(await token.balanceOf(alice.address)).to.equal(8n * TOKEN);
    expect((await distributor.activeEpoch()).number).to.equal(2n);
  });

  it("limits what a publisher (or a leaked publisher key) can do", async function () {
    const { distributor, publisher, admin, alice, stranger } = await setup();
    const t = tree([[alice.address, 5n * TOKEN]]);
    await expect(distributor.connect(stranger).publish(1, t.root, t.total, ethers.ZeroHash)).to.be.revertedWithCustomError(distributor, "AccessControlUnauthorizedAccount");

    const huge = tree([[stranger.address, MAX_INCREASE + 1n]]);
    await expect(distributor.connect(publisher).publish(1, huge.root, huge.total, ethers.ZeroHash)).to.be.revertedWithCustomError(distributor, "IncreaseTooLarge");

    await distributor.connect(publisher).publish(1, t.root, t.total, ethers.ZeroHash);
    await expect(distributor.connect(publisher).publish(1, t.root, t.total, ethers.ZeroHash)).to.be.revertedWithCustomError(distributor, "StaleEpoch");
    await increase(HOUR);
    const smaller = tree([[alice.address, 1n * TOKEN]]);
    await expect(distributor.connect(publisher).publish(2, smaller.root, smaller.total, ethers.ZeroHash)).to.be.revertedWithCustomError(distributor, "TotalDecreased");

    // A bad root can be cancelled before it becomes claimable.
    const bad = tree([[stranger.address, 6n * TOKEN]]);
    await distributor.connect(publisher).publish(2, bad.root, bad.total, ethers.ZeroHash);
    expect((await distributor.pendingEpoch()).root).to.equal(bad.root);
    await expect(distributor.connect(stranger).cancelPending()).to.be.revertedWithCustomError(distributor, "AccessControlUnauthorizedAccount");
    await expect(distributor.connect(admin).cancelPending()).to.emit(distributor, "RootCancelled");
    await increase(HOUR);
    await expect(distributor.claim(stranger.address, 6n * TOKEN, bad.proof(0))).to.be.revertedWithCustomError(distributor, "InvalidProof");
  });

  it("pauses claims and publishing", async function () {
    const { distributor, publisher, admin, alice, stranger } = await setup();
    const t = tree([[alice.address, 5n * TOKEN]]);
    await distributor.connect(publisher).publish(1, t.root, t.total, ethers.ZeroHash);
    await increase(HOUR);
    await expect(distributor.connect(stranger).pause()).to.be.revertedWithCustomError(distributor, "AccessControlUnauthorizedAccount");
    await distributor.connect(admin).pause();
    await expect(distributor.claim(alice.address, 5n * TOKEN, t.proof(0))).to.be.revertedWithCustomError(distributor, "EnforcedPause");
    await expect(distributor.connect(publisher).publish(2, t.root, t.total, ethers.ZeroHash)).to.be.revertedWithCustomError(distributor, "EnforcedPause");
    await distributor.connect(admin).unpause();
    await distributor.claim(alice.address, 5n * TOKEN, t.proof(0));
  });

  it("can't mint past the token cap, and only the distributor mints", async function () {
    const { token, admin, alice } = await setup();
    await expect(token.connect(alice).mint(alice.address, 1n)).to.be.revertedWithCustomError(token, "AccessControlUnauthorizedAccount");
    await token.connect(admin).grantRole(await token.MINTER_ROLE(), admin.address);
    await expect(token.connect(admin).mint(alice.address, CAP + 1n)).to.be.revertedWithCustomError(token, "ERC20ExceededCap");
    expect(await token.symbol()).to.equal("tROINT");
  });

  it("verifies a single-entry tree (empty proof)", async function () {
    const { token, distributor, publisher, alice } = await setup();
    const t = tree([[alice.address, 3n * TOKEN]]);
    expect(t.proof(0)).to.deep.equal([]);
    await distributor.connect(publisher).publish(1, t.root, t.total, ethers.ZeroHash);
    await increase(HOUR);
    await distributor.claim(alice.address, 3n * TOKEN, []);
    expect(await token.balanceOf(alice.address)).to.equal(3n * TOKEN);
  });
});
