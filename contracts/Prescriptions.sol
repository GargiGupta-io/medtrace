// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {IPrescriptions} from "./interfaces/IPrescriptions.sol";
import {IDrugRegistry} from "./interfaces/IDrugRegistry.sol";
import {Roles} from "./libraries/Roles.sol";
import {PoseidonT3} from "poseidon-solidity/PoseidonT3.sol";
import {RecallReportVerifier} from "./zk/RecallReportVerifier.sol";

/// @title Prescriptions
/// @notice Prescriptions from licensed prescribers, and the record of which
///         batch filled each one. Spec: contracts/interfaces/IPrescriptions.sol.
contract Prescriptions is IPrescriptions, ReentrancyGuard, ERC2771Context {
    /// @inheritdoc IPrescriptions
    uint64 public constant MAX_VALIDITY = 365 days;

    /// @inheritdoc IPrescriptions
    uint8 public constant REPORT_RECEIVED = 1;
    /// @inheritdoc IPrescriptions
    uint8 public constant REPORT_REACTION = 2;
    /// @inheritdoc IPrescriptions
    uint256 public constant REPORT_TREE_DEPTH = 16;

    uint256 internal constant MAX_DRUG_NAME_BYTES = 64; // same limit as DrugRegistry
    uint256 internal constant SNARK_FIELD =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;

    IDrugRegistry public immutable registry;
    RecallReportVerifier public immutable reportVerifier;
    address public inventoryManager;

    uint256 public prescriptionCount;
    mapping(uint256 => Prescription) private prescriptions;
    mapping(uint256 => Fill[]) private fills;

    // The report tree, kept as an incremental Merkle tree: only the rightmost
    // filled node at each level is stored, so an insert costs DEPTH hashes.
    uint256[REPORT_TREE_DEPTH] private zeros; // zeros[i]: root of an empty subtree of height i
    uint256[REPORT_TREE_DEPTH] private filledSubtrees;
    uint256 public reportRoot;
    uint256 public reportLeafCount;
    mapping(uint256 => bool) private knownRoots;
    mapping(uint256 => bool) public isNullifierUsed;
    mapping(uint256 => mapping(uint8 => uint256)) public reportCount;

    constructor(address registry_, address reportVerifier_, address trustedForwarder) ERC2771Context(trustedForwarder) {
        if (registry_ == address(0) || reportVerifier_ == address(0)) revert ZeroAddress();
        registry = IDrugRegistry(registry_);
        reportVerifier = RecallReportVerifier(reportVerifier_);
        uint256 z = 0;
        for (uint256 i = 0; i < REPORT_TREE_DEPTH; i++) {
            zeros[i] = z;
            z = PoseidonT3.hash([z, z]);
        }
        reportRoot = z; // the empty tree; deliberately not a known root
    }

    /// @inheritdoc IPrescriptions
    function setInventoryManager(address inventoryManager_) external {
        if (!registry.hasRole(Roles.ADMIN, _msgSender())) revert NotAdmin(_msgSender());
        if (inventoryManager_ == address(0)) revert ZeroAddress();
        if (inventoryManager != address(0)) revert AddressAlreadySet();
        inventoryManager = inventoryManager_;
        emit InventoryManagerSet(inventoryManager_);
    }

    /// @inheritdoc IPrescriptions
    function issuePrescription(string calldata drugName, uint256 quantity, uint64 expiresAt, bytes32 claimHash)
        external
        nonReentrant
        returns (uint256 rxId)
    {
        if (registry.paused()) revert Paused();
        if (!registry.hasRole(Roles.PRESCRIBER, _msgSender())) revert NotPrescriber(_msgSender());
        uint256 nameLength = bytes(drugName).length;
        if (
            quantity == 0 || nameLength == 0 || nameLength > MAX_DRUG_NAME_BYTES || claimHash == bytes32(0)
                || expiresAt <= block.timestamp || expiresAt > block.timestamp + MAX_VALIDITY
        ) revert InvalidPrescription();

        rxId = ++prescriptionCount;
        prescriptions[rxId] = Prescription({
            prescriber: _msgSender(),
            issuedAt: uint64(block.timestamp),
            expiresAt: expiresAt,
            cancelled: false,
            quantity: quantity,
            dispensed: 0,
            claimHash: claimHash,
            drugName: drugName
        });
        emit PrescriptionIssued(rxId, _msgSender(), drugName, quantity, expiresAt);
    }

    /// @inheritdoc IPrescriptions
    function cancelPrescription(uint256 rxId) external nonReentrant {
        Prescription storage rx = _existing(rxId);
        if (rx.prescriber != _msgSender()) revert NotYourPrescription(_msgSender());
        if (rx.cancelled) revert PrescriptionIsCancelled(rxId);
        rx.cancelled = true;
        emit PrescriptionCancelled(rxId, _msgSender());
    }

    /// @inheritdoc IPrescriptions
    function recordFill(
        uint256 rxId,
        bytes32 claimSecret,
        uint256 batchId,
        uint256 quantity,
        address pharmacy,
        uint256 reportLeaf
    ) external {
        if (_msgSender() != inventoryManager) revert CallerNotInventory(_msgSender());
        Prescription storage rx = _existing(rxId);
        if (rx.cancelled) revert PrescriptionIsCancelled(rxId);
        if (block.timestamp >= rx.expiresAt) revert PrescriptionExpired(rxId, rx.expiresAt);
        if (keccak256(abi.encodePacked(claimSecret)) != rx.claimHash) revert WrongClaim(rxId);
        if (keccak256(bytes(registry.getBatchDetails(batchId).drugName)) != keccak256(bytes(rx.drugName))) {
            revert WrongDrug(rxId, batchId);
        }
        uint256 remaining = rx.quantity - rx.dispensed;
        if (quantity > remaining) revert OverPrescribed(rxId, remaining, quantity);

        rx.dispensed += quantity;
        fills[rxId].push(Fill({batchId: batchId, quantity: quantity, pharmacy: pharmacy, timestamp: uint64(block.timestamp)}));
        emit PrescriptionFilled(rxId, batchId, pharmacy, quantity, remaining - quantity);
        _insertReportLeaf(reportLeaf);
    }

    /// @inheritdoc IPrescriptions
    function submitReport(
        uint256 batchId,
        uint8 kind,
        uint256 root,
        uint256 nullifier,
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c
    ) external nonReentrant {
        if (kind != REPORT_RECEIVED && kind != REPORT_REACTION) revert InvalidReportKind(kind);
        if (!knownRoots[root]) revert UnknownReportRoot(root);
        if (isNullifierUsed[nullifier]) revert ReportAlreadyFiled(nullifier);
        // Public signals in the circuit's declaration order: root, batchId, kind, nullifier.
        if (!reportVerifier.verifyProof(a, b, c, [root, batchId, uint256(kind), nullifier])) {
            revert InvalidReportProof();
        }
        isNullifierUsed[nullifier] = true;
        reportCount[batchId][kind] += 1;
        emit RecallReported(batchId, kind, nullifier);
    }

    /// @inheritdoc IPrescriptions
    function isKnownReportRoot(uint256 root) external view returns (bool) {
        return knownRoots[root];
    }

    /// @inheritdoc IPrescriptions
    function getPrescription(uint256 rxId) external view returns (Prescription memory) {
        return _existing(rxId);
    }

    /// @inheritdoc IPrescriptions
    function getFills(uint256 rxId) external view returns (Fill[] memory) {
        _existing(rxId);
        return fills[rxId];
    }

    function _insertReportLeaf(uint256 leaf) private {
        if (leaf == 0 || leaf >= SNARK_FIELD) revert InvalidReportLeaf();
        uint256 index = reportLeafCount;
        if (index == 1 << REPORT_TREE_DEPTH) revert ReportTreeFull();
        uint256 node = leaf;
        uint256 i = index;
        for (uint256 level = 0; level < REPORT_TREE_DEPTH; level++) {
            if (i & 1 == 0) {
                filledSubtrees[level] = node;
                node = PoseidonT3.hash([node, zeros[level]]);
            } else {
                node = PoseidonT3.hash([filledSubtrees[level], node]);
            }
            i >>= 1;
        }
        reportLeafCount = index + 1;
        reportRoot = node;
        knownRoots[node] = true;
        emit ReportLeafAdded(index, leaf, node);
    }

    function _existing(uint256 rxId) private view returns (Prescription storage rx) {
        if (rxId == 0 || rxId > prescriptionCount) revert PrescriptionNotFound(rxId);
        return prescriptions[rxId];
    }
}
