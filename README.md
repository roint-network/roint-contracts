# ROInt contracts

Solidity contracts for [ROInt.network](https://github.com/roint-network) on Peaq. Raw sensor
data stays off-chain; the chain holds identities, proofs, and rewards.

| Contract | What it does |
|---|---|
| `NodeRegistry` | Each ROInt Node's chip P-256 public key and owner. The contract verifies the chip's signature (OpenZeppelin P256) and the owner's wallet signature itself, so no server has to be trusted. Two-signature transfers with a nonce. Operators can only flag a node as revoked. |
| `ROIntToken` | **tROINT**, the ERC-20 test reward (capped, 18 decimals, no monetary value). Only `MINTER_ROLE` (the distributor) can mint. |
| `RewardDistributor` | Cumulative Merkle claims. Once a day the network publishes one root over every wallet's total earned tROINT; each owner claims the difference from what they already claimed. |

## Deployed on Peaq Agung testnet (chain 9990)

| Contract | Address |
|---|---|
| NodeRegistry | [`0x90C38b1B6E66509A0236397E8410A25A738086a1`](https://agung-testnet.subscan.io/account/0x90C38b1B6E66509A0236397E8410A25A738086a1) |
| ROIntToken (tROINT) | [`0xCe757B064F383A91d6edAaf1c8B62F96A29e9121`](https://agung-testnet.subscan.io/account/0xCe757B064F383A91d6edAaf1c8B62F96A29e9121) |
| RewardDistributor | [`0x8fFdb08474c084B65f5ecFA38f6a7E96DfC051BE`](https://agung-testnet.subscan.io/account/0x8fFdb08474c084B65f5ecFA38f6a7E96DfC051BE) |

Deployment transactions and parameters: [`deployments/9990.json`](deployments/9990.json).

Roles: the deployer (`0x91B7…BfAc`) is admin (pause, cancel a pending root, change limits,
revoke nodes). The network server's anchor wallet (`0xdfAe…4738`) holds `PUBLISHER_ROLE` on the
distributor and relays node registrations (it pays the gas; owners need no tokens to join).

## How rewards reach a wallet

1. Every valid upload adds to the wallet's total in the network's reward ledger (off-chain).
2. Once a day the server builds a Merkle tree of `(wallet, total earned so far)` and calls
   `publish(number, root, total, dataHash)`. `dataHash` is the SHA-256 of the published list
   (`address,cumulativeWei` lines), served at `/api/rewards/epochs/<n>?format=csv`.
3. After `delay` (10 minutes) the root becomes claimable. The owner calls
   `claim(account, cumulative, proof)` from the app; anyone may submit it, and the tokens always
   go to `account`.

Leaves follow OpenZeppelin's `StandardMerkleTree`:
`keccak256(bytes.concat(keccak256(abi.encode(account, cumulative))))`, sorted-pair hashing.

Limits that contain a leaked publisher key: roots wait `delay` and can be cancelled meanwhile,
one root can raise the total by at most `maxIncrease`, totals never decrease, and the admin can
pause claims and publishing.

## Test

```bash
npm install
npm test
```

## Deploy

```bash
cp .env.example .env    # set PEAQ_DEPLOYER_PRIVATE_KEY (a testnet-only key with some AGUNG)
npm run deploy:agung    # deploys all three, grants MINTER_ROLE, writes deployments/<chainId>.json
```

Then set the three addresses for the chain in the admin console (Settings → Chain), or in the
network settings document. Never commit `.env`.

## Contributing

Issues and pull requests are welcome. Read the [contributing guide](https://github.com/roint-network/.github/blob/main/CONTRIBUTING.md)
(branches, versions, CI) and the [code of conduct](https://github.com/roint-network/.github/blob/main/CODE_OF_CONDUCT.md). Report
vulnerabilities privately as described in [SECURITY.md](https://github.com/roint-network/.github/blob/main/SECURITY.md), never in a public issue.
Changes are listed in [CHANGELOG.md](CHANGELOG.md).

## Licence

Apache-2.0 (see [LICENSE](LICENSE)). Unaudited: testnet only.
