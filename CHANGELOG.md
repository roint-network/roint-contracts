# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/) (0.x while ROInt is a research prototype on testnet).
Each release is an annotated tag `vX.Y.Z` with a GitHub Release built from its section below.

## [Unreleased]

## [0.1.0] - first public release

### Added

- `NodeRegistry`: each node's chip P-256 key and owner, with both signatures verified on-chain.
- `ROIntToken` (tROINT): capped ERC-20 test reward with no monetary value, minted only by the distributor.
- `RewardDistributor`: cumulative Merkle claims with a publish delay, a per-root increase limit, cancel, and pause.
- Deployed on Peaq Agung testnet (chain 9990); addresses and parameters in `deployments/9990.json`. Unaudited: testnet only.
