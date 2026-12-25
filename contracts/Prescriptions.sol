// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IPrescriptions} from "./interfaces/IPrescriptions.sol";
import {IDrugRegistry} from "./interfaces/IDrugRegistry.sol";
import {Roles} from "./libraries/Roles.sol";

/// @title Prescriptions
/// @notice Prescriptions from licensed prescribers, and the record of which
///         batch filled each one. Spec: contracts/interfaces/IPrescriptions.sol.
contract Prescriptions is IPrescriptions, ReentrancyGuard {
    /// @inheritdoc IPrescriptions
    uint64 public constant MAX_VALIDITY = 365 days;

    uint256 internal constant MAX_DRUG_NAME_BYTES = 64; // same limit as DrugRegistry

    IDrugRegistry public immutable registry;
    address public inventoryManager;

    uint256 public prescriptionCount;
    mapping(uint256 => Prescription) private prescriptions;
    mapping(uint256 => Fill[]) private fills;

    constructor(address registry_) {
        if (registry_ == address(0)) revert ZeroAddress();
        registry = IDrugRegistry(registry_);
    }

    /// @inheritdoc IPrescriptions
    function setInventoryManager(address inventoryManager_) external {
        if (!registry.hasRole(Roles.ADMIN, msg.sender)) revert NotAdmin(msg.sender);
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
        if (!registry.hasRole(Roles.PRESCRIBER, msg.sender)) revert NotPrescriber(msg.sender);
        uint256 nameLength = bytes(drugName).length;
        if (
            quantity == 0 || nameLength == 0 || nameLength > MAX_DRUG_NAME_BYTES || claimHash == bytes32(0)
                || expiresAt <= block.timestamp || expiresAt > block.timestamp + MAX_VALIDITY
        ) revert InvalidPrescription();

        rxId = ++prescriptionCount;
        prescriptions[rxId] = Prescription({
            prescriber: msg.sender,
            issuedAt: uint64(block.timestamp),
            expiresAt: expiresAt,
            cancelled: false,
            quantity: quantity,
            dispensed: 0,
            claimHash: claimHash,
            drugName: drugName
        });
        emit PrescriptionIssued(rxId, msg.sender, drugName, quantity, expiresAt);
    }

    /// @inheritdoc IPrescriptions
    function cancelPrescription(uint256 rxId) external nonReentrant {
        Prescription storage rx = _existing(rxId);
        if (rx.prescriber != msg.sender) revert NotYourPrescription(msg.sender);
        if (rx.cancelled) revert PrescriptionIsCancelled(rxId);
        rx.cancelled = true;
        emit PrescriptionCancelled(rxId, msg.sender);
    }

    /// @inheritdoc IPrescriptions
    function recordFill(uint256 rxId, bytes32 claimSecret, uint256 batchId, uint256 quantity, address pharmacy)
        external
    {
        if (msg.sender != inventoryManager) revert CallerNotInventory(msg.sender);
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

    function _existing(uint256 rxId) private view returns (Prescription storage rx) {
        if (rxId == 0 || rxId > prescriptionCount) revert PrescriptionNotFound(rxId);
        return prescriptions[rxId];
    }
}
