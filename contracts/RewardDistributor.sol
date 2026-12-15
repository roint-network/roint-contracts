// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";

interface IMintable {
    function mint(address to, uint256 amount) external;
}

/// @title ROInt reward distributor: cumulative Merkle claims
/// @notice Each epoch the network publishes one Merkle root over (account, total earned so far).
/// An account claims the difference between its total and what it already claimed, so one
/// root per epoch serves every contributor and nothing can be claimed twice.
///
/// Safety, so a leaked publisher key can't drain the cap:
///  - a published root only becomes claimable after `delay`, and the admin or a pauser can
///    cancel it meanwhile;
///  - one epoch can raise the total by at most `maxIncrease`;
///  - totals only grow, and claims stop while paused.
///
/// Leaves follow OpenZeppelin's StandardMerkleTree: keccak256(bytes.concat(keccak256(abi.encode(account, cumulative)))).
contract RewardDistributor is AccessControl, Pausable {
    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    struct Epoch {
        uint64 number;
        uint64 activatesAt;
        bytes32 root;
        /// Sum of every account's cumulative amount in this root.
        uint256 total;
        /// sha256 of the published list of (account, cumulative), so anyone can rebuild the tree.
        bytes32 dataHash;
    }

    IMintable public immutable token;
    uint64 public delay;
    uint256 public maxIncrease;

    Epoch private _active;
    Epoch private _pending;
    mapping(address account => uint256 amount) public claimed;
    uint256 public totalClaimed;

    event RootPublished(uint64 indexed number, bytes32 root, uint256 total, bytes32 dataHash, uint64 activatesAt);
    event RootCancelled(uint64 indexed number, bytes32 root);
    event Claimed(address indexed account, uint64 indexed epoch, uint256 amount, uint256 cumulative);
    event LimitsChanged(uint64 delay, uint256 maxIncrease);

    error StaleEpoch();
    error TotalDecreased();
    error IncreaseTooLarge();
    error InvalidProof();
    error NothingToClaim();
    error NoPendingRoot();

    constructor(address token_, address admin, address publisher, uint64 delay_, uint256 maxIncrease_) {
        token = IMintable(token_);
        delay = delay_;
        maxIncrease = maxIncrease_;
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(PAUSER_ROLE, admin);
        _grantRole(PUBLISHER_ROLE, publisher);
        emit LimitsChanged(delay_, maxIncrease_);
    }

    /// @notice The root claims are checked against right now (a pending one counts once its delay passed).
    function activeEpoch() public view returns (Epoch memory) {
        return _pending.root != bytes32(0) && block.timestamp >= _pending.activatesAt ? _pending : _active;
    }

    /// @notice A published root still inside its delay, or an empty Epoch.
    function pendingEpoch() external view returns (Epoch memory) {
        return _pending.root != bytes32(0) && block.timestamp < _pending.activatesAt ? _pending : Epoch(0, 0, bytes32(0), 0, bytes32(0));
    }

    /// @notice Publishes the next epoch's root. It replaces a root that is still pending.
    function publish(uint64 number, bytes32 root, uint256 total, bytes32 dataHash) external onlyRole(PUBLISHER_ROLE) whenNotPaused {
        _sync();
        if (number <= _active.number || (_pending.root != bytes32(0) && number <= _pending.number)) revert StaleEpoch();
        if (total < _active.total) revert TotalDecreased();
        if (total - _active.total > maxIncrease) revert IncreaseTooLarge();
        uint64 activatesAt = uint64(block.timestamp) + delay;
        _pending = Epoch(number, activatesAt, root, total, dataHash);
        emit RootPublished(number, root, total, dataHash, activatesAt);
    }

    /// @notice Stops a root that hasn't become claimable yet (e.g. a mistake or a leaked key).
    function cancelPending() external {
        if (!hasRole(PAUSER_ROLE, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) revert AccessControlUnauthorizedAccount(msg.sender, PAUSER_ROLE);
        if (_pending.root == bytes32(0) || block.timestamp >= _pending.activatesAt) revert NoPendingRoot();
        emit RootCancelled(_pending.number, _pending.root);
        delete _pending;
    }

    /// @notice Mints `account`'s unclaimed rewards to `account`. Anyone may submit it (e.g. a gas relayer);
    /// the tokens always go to the account in the proof.
    function claim(address account, uint256 cumulative, bytes32[] calldata proof) external whenNotPaused returns (uint256 amount) {
        _sync();
        bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(account, cumulative))));
        if (!MerkleProof.verifyCalldata(proof, _active.root, leaf)) revert InvalidProof();
        uint256 already = claimed[account];
        if (cumulative <= already) revert NothingToClaim();
        amount = cumulative - already;
        claimed[account] = cumulative;
        totalClaimed += amount;
        token.mint(account, amount);
        emit Claimed(account, _active.number, amount, cumulative);
    }

    function setLimits(uint64 delay_, uint256 maxIncrease_) external onlyRole(DEFAULT_ADMIN_ROLE) {
        delay = delay_;
        maxIncrease = maxIncrease_;
        emit LimitsChanged(delay_, maxIncrease_);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(DEFAULT_ADMIN_ROLE) {
        _unpause();
    }

    /// Promotes the pending root once its delay has passed.
    function _sync() private {
        if (_pending.root != bytes32(0) && block.timestamp >= _pending.activatesAt) {
            _active = _pending;
            delete _pending;
        }
    }
}
