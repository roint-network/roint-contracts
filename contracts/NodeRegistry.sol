// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {P256} from "@openzeppelin/contracts/utils/cryptography/P256.sol";
import {Strings} from "@openzeppelin/contracts/utils/Strings.sol";

/**
 * @title ROInt node registry
 * @notice On-chain identity for ROInt sensor nodes. A node is an ESP32 whose P-256 key is
 * generated on the chip and never leaves it; its node ID is the first 8 bytes of
 * SHA-256(0x04 || x || y).
 *
 * Registration is permissionless and needs no trust in ROInt's servers: the contract itself
 * checks (1) that the node ID matches the public key, (2) the chip's P-256 signature over a
 * one-time challenge (OpenZeppelin P256: the native precompile where the chain has one, a
 * pure-Solidity verifier otherwise), and (3) the owner's wallet signature binding the node to
 * that challenge. These are exactly the two signatures of ROInt's join flow, so anyone (for
 * example ROInt's relayer, paying the gas) can submit them on the owner's behalf.
 *
 * Transfers need two wallet signatures, the current owner's and the new owner's, so a node
 * can never be pushed to a mistyped address or taken without consent.
 */
contract NodeRegistry is AccessControl {
    using Strings for address;
    using Strings for uint256;

    /// @notice May mark a node revoked (e.g. reported stolen) or restore it. Cannot move ownership.
    bytes32 public constant OPERATOR_ROLE = keccak256("OPERATOR_ROLE");

    string private constant CHALLENGE_PREFIX = "roint-node-challenge:";

    struct Node {
        bytes32 qx;
        bytes32 qy;
        address owner;
        uint64 registeredAt;
        uint64 transferNonce;
        bool revoked;
    }

    mapping(bytes8 nodeId => Node) private _nodes;
    mapping(bytes32 challenge => bool) public challengeUsed;
    uint256 public nodeCount;

    event NodeRegistered(bytes8 indexed nodeId, address indexed owner, bytes32 qx, bytes32 qy, bytes32 challenge);
    event NodeTransferred(bytes8 indexed nodeId, address indexed from, address indexed to, uint64 nonce);
    event NodeRevoked(bytes8 indexed nodeId, bool revoked);

    error NodeIdMismatch();
    error AlreadyRegistered(bytes8 nodeId);
    error UnknownNode(bytes8 nodeId);
    error ChallengeAlreadyUsed();
    error BadDeviceSignature();
    error BadOwnerSignature();
    error BadRecipientSignature();
    error InvalidRecipient();
    error NodeIsRevoked(bytes8 nodeId);

    constructor(address admin) {
        _grantRole(DEFAULT_ADMIN_ROLE, admin);
        _grantRole(OPERATOR_ROLE, admin);
    }

    // ---------------------------------------------------------------- views

    function getNode(bytes8 nodeId) external view returns (Node memory) {
        return _nodes[nodeId];
    }

    function ownerOf(bytes8 nodeId) external view returns (address) {
        return _nodes[nodeId].owner;
    }

    /// @notice The node ID for a public key: first 8 bytes of SHA-256 of the uncompressed point.
    function nodeIdOf(bytes32 qx, bytes32 qy) public pure returns (bytes8) {
        return bytes8(sha256(abi.encodePacked(bytes1(0x04), qx, qy)));
    }

    /// @notice The text the owner's wallet signs when claiming (same as the ROInt join flow).
    function ownershipMessage(bytes8 nodeId, bytes32 challenge) public pure returns (string memory) {
        return string.concat("ROInt.network node ownership\nNode: ", _hex(uint64(nodeId), 8), "\nChallenge: ", _hex(uint256(challenge), 32));
    }

    function transferMessage(bytes8 nodeId, address from, address to, uint64 nonce) public pure returns (string memory) {
        return string.concat("ROInt.network node transfer\n", _transferBody(nodeId, from, to, nonce));
    }

    function acceptanceMessage(bytes8 nodeId, address from, address to, uint64 nonce) public pure returns (string memory) {
        return string.concat("ROInt.network node transfer acceptance\n", _transferBody(nodeId, from, to, nonce));
    }

    // ---------------------------------------------------------------- writes

    /**
     * @notice Registers a node. `r`/`s` is the chip's P-256 signature (low-s form) over
     * SHA-256("roint-node-challenge:" || hex(challenge)); `ownerSignature` is the owner's
     * personal_sign over {ownershipMessage}. Callable by anyone.
     */
    function registerNode(
        bytes8 nodeId,
        bytes32 qx,
        bytes32 qy,
        bytes32 challenge,
        bytes32 r,
        bytes32 s,
        address owner,
        bytes calldata ownerSignature
    ) external {
        if (nodeIdOf(qx, qy) != nodeId) revert NodeIdMismatch();
        if (_nodes[nodeId].owner != address(0)) revert AlreadyRegistered(nodeId);
        if (challengeUsed[challenge]) revert ChallengeAlreadyUsed();

        bytes32 digest = sha256(bytes(string.concat(CHALLENGE_PREFIX, _hex(uint256(challenge), 32))));
        if (!P256.verify(digest, r, s, qx, qy)) revert BadDeviceSignature();
        if (owner == address(0) || !_signedBy(ownershipMessage(nodeId, challenge), ownerSignature, owner)) revert BadOwnerSignature();

        challengeUsed[challenge] = true;
        _nodes[nodeId] = Node({qx: qx, qy: qy, owner: owner, registeredAt: uint64(block.timestamp), transferNonce: 0, revoked: false});
        unchecked {
            nodeCount += 1;
        }
        emit NodeRegistered(nodeId, owner, qx, qy, challenge);
    }

    /**
     * @notice Moves a node to `to`. Needs the current owner's signature over {transferMessage}
     * and the recipient's over {acceptanceMessage}, both for the node's current transfer nonce.
     * Callable by anyone (e.g. a relayer paying gas).
     */
    function transferNode(bytes8 nodeId, address to, bytes calldata ownerSignature, bytes calldata recipientSignature) external {
        Node storage node = _nodes[nodeId];
        address from = node.owner;
        if (from == address(0)) revert UnknownNode(nodeId);
        if (node.revoked) revert NodeIsRevoked(nodeId);
        if (to == address(0) || to == from) revert InvalidRecipient();
        uint64 nonce = node.transferNonce;
        if (!_signedBy(transferMessage(nodeId, from, to, nonce), ownerSignature, from)) revert BadOwnerSignature();
        if (!_signedBy(acceptanceMessage(nodeId, from, to, nonce), recipientSignature, to)) revert BadRecipientSignature();
        node.owner = to;
        node.transferNonce = nonce + 1;
        emit NodeTransferred(nodeId, from, to, nonce);
    }

    function setRevoked(bytes8 nodeId, bool revoked) external onlyRole(OPERATOR_ROLE) {
        if (_nodes[nodeId].owner == address(0)) revert UnknownNode(nodeId);
        _nodes[nodeId].revoked = revoked;
        emit NodeRevoked(nodeId, revoked);
    }

    // ---------------------------------------------------------------- internals

    function _transferBody(bytes8 nodeId, address from, address to, uint64 nonce) private pure returns (string memory) {
        return string.concat(
            "Node: ", _hex(uint64(nodeId), 8),
            "\nFrom: ", from.toHexString(),
            "\nTo: ", to.toHexString(),
            "\nNonce: ", uint256(nonce).toString()
        );
    }

    function _signedBy(string memory message, bytes calldata signature, address signer) private pure returns (bool) {
        (address recovered, ECDSA.RecoverError err, ) = ECDSA.tryRecover(MessageHashUtils.toEthSignedMessageHash(bytes(message)), signature);
        return err == ECDSA.RecoverError.NoError && recovered == signer;
    }

    /// @dev Lowercase hex without "0x", exactly `length` bytes wide.
    function _hex(uint256 value, uint256 length) private pure returns (string memory) {
        bytes memory out = new bytes(length * 2);
        bytes16 digits = "0123456789abcdef";
        for (uint256 i = length * 2; i > 0; --i) {
            out[i - 1] = digits[value & 0xf];
            value >>= 4;
        }
        return string(out);
    }
}
