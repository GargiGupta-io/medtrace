// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {IInventoryManager} from "./interfaces/IInventoryManager.sol";
import {IDrugRegistry} from "./interfaces/IDrugRegistry.sol";
import {IPrescriptions} from "./interfaces/IPrescriptions.sol";
import {Roles} from "./libraries/Roles.sol";

contract InventoryManager is IInventoryManager, ReentrancyGuard, ERC2771Context {
    uint256 public constant EXPIRY_WARNING_WINDOW = 30 days;

    IDrugRegistry public immutable registry;
    address public immutable supplyChain;

    mapping(address => mapping(uint256 => uint256)) private facilityStock;
    mapping(uint256 => bool) private recalled;
    mapping(address => mapping(uint256 => uint256)) private reorderThreshold;
    mapping(uint256 => DispenseRecord[]) private dispensingLog;
    mapping(uint256 => address[]) private holders;
    mapping(uint256 => mapping(address => uint256)) private holderSlot;

    mapping(uint256 => bool) private quarantined;
    /// @dev True when a regulator imposed the current quarantine, so the manufacturer can't lift it.
    mapping(uint256 => bool) private quarantinedByRegulator;
    mapping(uint256 => DestructionRecord[]) private destructionLog;
    mapping(uint256 => uint256) private totalDispensed;
    mapping(uint256 => uint256) private totalDestroyed;
    /// @dev ExpiryWarning has already been emitted for this batch.
    mapping(uint256 => bool) private expiryWarned;

    mapping(uint256 => SerialSet) private serials;
    /// @dev batchId => commitment => where and when it was dispensed.
    mapping(uint256 => mapping(bytes32 => SerialUse)) private serialUse;

    /// @notice The Prescriptions contract. Set once after deployment.
    IPrescriptions public prescriptions;
    /// @inheritdoc IInventoryManager
    address public coldChain;
    mapping(uint256 => bool) private prescriptionOnly;

    /// @dev Both addresses are immutable, so a mistake here can only be fixed
    ///      by redeploying; catch the obvious one now.
    constructor(address registry_, address supplyChain_, address trustedForwarder) ERC2771Context(trustedForwarder) {
        if (registry_ == address(0) || supplyChain_ == address(0)) {
            revert ZeroAddress();
        }
        registry = IDrugRegistry(registry_);
        supplyChain = supplyChain_;
    }

    function _addHolder(uint256 batchId, address facility) private {
        if (holderSlot[batchId][facility] != 0) return;

        holders[batchId].push(facility);
        holderSlot[batchId][facility] = holders[batchId].length;
    }

    function _removeHolder(uint256 batchId, address facility) private {
        uint256 slot = holderSlot[batchId][facility];
        if (slot == 0) return;

        address[] storage list = holders[batchId];
        address last = list[list.length - 1];

        list[slot - 1] = last;
        holderSlot[batchId][last] = slot;
        list.pop();

        delete holderSlot[batchId][facility];
    }

    /// @dev `alert` is false for write-offs: a low-stock warning for a recalled
    ///      or expired batch would only be noise.
    function _debit(uint256 batchId, address facility, uint256 quantity, bool alert) private {
        uint256 available = facilityStock[facility][batchId];

        if (available < quantity) {
            revert InsufficientStock(batchId, facility, available, quantity);
        }

        uint256 remaining = available - quantity;
        facilityStock[facility][batchId] = remaining;

        if (remaining == 0) {
            _removeHolder(batchId, facility);
        }

        uint256 threshold = reorderThreshold[facility][batchId];

        if (alert && remaining < threshold) {
            emit LowStockAlert(batchId, facility, remaining, threshold);
        }
    }

    /// @dev The batch's original manufacturer, and only while it still holds
    ///      MANUFACTURER: a revoked manufacturer loses recall and quarantine powers.
    function _isOwnManufacturer(uint256 batchId) private view returns (bool) {
        return _msgSender() == registry.getManufacturer(batchId) &&
            registry.hasRole(Roles.MANUFACTURER, _msgSender());
    }

    /// @dev Once per batch: the first move or dispense inside the window warns,
    ///      later ones stay quiet instead of repeating the same news.
    function _maybeWarnExpiry(uint256 batchId) private {
        if (expiryWarned[batchId]) {
            return;
        }

        uint64 expiryDate = registry.getExpiry(batchId);

        if (
            block.timestamp < expiryDate &&
            expiryDate - block.timestamp <= EXPIRY_WARNING_WINDOW
        ) {
            expiryWarned[batchId] = true;
            emit ExpiryWarning(batchId, expiryDate);
        }
    }

    function updateStock(
        uint256 batchId,
        address from,
        address to,
        uint256 quantity
    ) external override {
        if (_msgSender() != supplyChain) {
            revert CallerNotSupplyChain(_msgSender());
        }

        if (quantity == 0) {
            revert ZeroQuantity();
        }

        if (from != address(0)) {
            _debit(batchId, from, quantity, true);
        }

        if (facilityStock[to][batchId] == 0) {
            _addHolder(batchId, to);
        }

        facilityStock[to][batchId] += quantity;

        emit StockUpdated(batchId, from, to, quantity);
        _maybeWarnExpiry(batchId);
    }

    /// @dev Every rule a dispense must pass, in the interface's order. Shared
    ///      by both dispense paths so they can't drift apart.
    function _checkDispensable(uint256 batchId, uint256 quantity) private view {
        if (registry.paused()) {
            revert Paused();
        }

        if (!registry.hasRole(Roles.PHARMACY, _msgSender())) {
            revert NotPharmacy(_msgSender());
        }

        if (quantity == 0) {
            revert ZeroQuantity();
        }

        if (recalled[batchId]) {
            revert BatchIsRecalled(batchId);
        }

        if (quarantined[batchId]) {
            revert BatchIsQuarantined(batchId);
        }

        if (!checkExpiry(batchId)) {
            revert BatchIsExpired(batchId);
        }
    }

    function _recordDispense(uint256 batchId, uint256 quantity) private {
        _debit(batchId, _msgSender(), quantity, true);
        totalDispensed[batchId] += quantity;

        dispensingLog[batchId].push(
            DispenseRecord(_msgSender(), quantity, uint64(block.timestamp))
        );

        emit DrugDispensed(batchId, _msgSender(), quantity);
        _maybeWarnExpiry(batchId);
    }

    function dispenseDrug(
        uint256 batchId,
        uint256 quantity
    ) external override nonReentrant {
        _checkDispensable(batchId, quantity);

        if (serials[batchId].root != bytes32(0)) {
            revert SerialsRequired(batchId);
        }

        if (prescriptionOnly[batchId]) {
            revert PrescriptionRequired(batchId);
        }

        _recordDispense(batchId, quantity);
    }

    function dispensePrescribed(
        uint256 batchId,
        uint256 quantity,
        uint256 rxId,
        bytes32 claimSecret,
        uint256 reportLeaf
    ) external override nonReentrant {
        _checkDispensable(batchId, quantity);

        if (serials[batchId].root != bytes32(0)) {
            revert SerialsRequired(batchId);
        }

        IPrescriptions rx = _prescriptionsOrRevert();
        _recordDispense(batchId, quantity);

        // Interaction last. Any prescription rule it breaks undoes the dispense.
        rx.recordFill(rxId, claimSecret, batchId, quantity, _msgSender(), reportLeaf);
    }

    function setPrescriptionOnly(uint256 batchId) external override {
        if (!_isOwnManufacturer(batchId)) {
            revert NotBatchManufacturer(_msgSender());
        }

        if (prescriptionOnly[batchId]) {
            revert AlreadyPrescriptionOnly(batchId);
        }

        prescriptionOnly[batchId] = true;
        emit PrescriptionOnlySet(batchId);
    }

    function setPrescriptions(address prescriptions_) external override {
        if (!registry.hasRole(Roles.ADMIN, _msgSender())) {
            revert NotAdmin(_msgSender());
        }

        if (prescriptions_ == address(0)) {
            revert ZeroAddress();
        }

        if (address(prescriptions) != address(0)) {
            revert AddressAlreadySet();
        }

        prescriptions = IPrescriptions(prescriptions_);
        emit PrescriptionsSet(prescriptions_);
    }

    function setColdChain(address coldChain_) external override {
        if (!registry.hasRole(Roles.ADMIN, _msgSender())) {
            revert NotAdmin(_msgSender());
        }

        if (coldChain_ == address(0)) {
            revert ZeroAddress();
        }

        if (coldChain != address(0)) {
            revert AddressAlreadySet();
        }

        coldChain = coldChain_;
        emit ColdChainSet(coldChain_);
    }

    function isPrescriptionOnly(
        uint256 batchId
    ) external view override returns (bool) {
        return prescriptionOnly[batchId];
    }

    function _prescriptionsOrRevert() private view returns (IPrescriptions rx) {
        rx = prescriptions;
        if (address(rx) == address(0)) {
            revert PrescriptionsNotSet();
        }
    }

    function registerSerials(
        uint256 batchId,
        bytes32 root,
        uint64 count,
        string calldata listCid
    ) external override {
        if (!_isOwnManufacturer(batchId)) {
            revert NotBatchManufacturer(_msgSender());
        }

        if (serials[batchId].root != bytes32(0)) {
            revert SerialsAlreadySet(batchId);
        }

        if (
            root == bytes32(0) ||
            count == 0 ||
            count > registry.getBatchDetails(batchId).quantity ||
            bytes(listCid).length == 0
        ) {
            revert InvalidSerialSet(batchId);
        }

        if (totalDispensed[batchId] != 0) {
            revert DispensingStarted(batchId);
        }

        serials[batchId] = SerialSet(root, count, 0, listCid);
        emit SerialsRegistered(batchId, root, count, listCid);
    }

    function withdrawSerials(uint256 batchId) external override {
        if (!_isOwnManufacturer(batchId)) {
            revert NotBatchManufacturer(_msgSender());
        }

        SerialSet storage set = serials[batchId];
        if (set.root == bytes32(0)) {
            revert SerialsNotSet(batchId);
        }

        if (set.used != 0) {
            revert SerialsInUse(batchId);
        }

        delete serials[batchId];
        emit SerialsWithdrawn(batchId);
    }

    function dispenseSerialised(
        uint256 batchId,
        bytes32[] calldata secrets,
        bytes32[][] calldata proofs
    ) external override nonReentrant {
        _checkSerialised(batchId, secrets, proofs);

        if (prescriptionOnly[batchId]) {
            revert PrescriptionRequired(batchId);
        }

        _dispenseSerials(batchId, secrets, proofs);
    }

    function dispenseSerialisedPrescribed(
        uint256 batchId,
        bytes32[] calldata secrets,
        bytes32[][] calldata proofs,
        uint256 rxId,
        bytes32 claimSecret,
        uint256 reportLeaf
    ) external override nonReentrant {
        _checkSerialised(batchId, secrets, proofs);
        IPrescriptions rx = _prescriptionsOrRevert();
        _dispenseSerials(batchId, secrets, proofs);

        rx.recordFill(rxId, claimSecret, batchId, secrets.length, _msgSender(), reportLeaf);
    }

    function _checkSerialised(
        uint256 batchId,
        bytes32[] calldata secrets,
        bytes32[][] calldata proofs
    ) private view {
        _checkDispensable(batchId, secrets.length);

        if (proofs.length != secrets.length) {
            revert LengthMismatch();
        }

        if (serials[batchId].root == bytes32(0)) {
            revert SerialsNotSet(batchId);
        }
    }

    /// @dev Burns each pack's code, then dispenses one unit per pack.
    function _dispenseSerials(
        uint256 batchId,
        bytes32[] calldata secrets,
        bytes32[][] calldata proofs
    ) private {
        SerialSet storage set = serials[batchId];

        for (uint256 i = 0; i < secrets.length; i++) {
            bytes32 commitment = keccak256(abi.encodePacked(secrets[i]));
            bytes32 leaf = keccak256(bytes.concat(keccak256(abi.encode(batchId, commitment))));

            if (!MerkleProof.verifyCalldata(proofs[i], set.root, leaf)) {
                revert InvalidSerial(batchId, commitment);
            }

            SerialUse storage use = serialUse[batchId][commitment];
            if (use.pharmacy != address(0)) {
                revert SerialAlreadyDispensed(batchId, commitment, use.pharmacy, use.timestamp);
            }

            use.pharmacy = _msgSender();
            use.timestamp = uint64(block.timestamp);
            emit SerialDispensed(batchId, commitment, _msgSender());
        }

        set.used += uint64(secrets.length);
        _recordDispense(batchId, secrets.length);
    }

    function flagRecall(
        uint256 batchId,
        string calldata reason
    ) external override nonReentrant {
        if (!_isOwnManufacturer(batchId) && !registry.hasRole(Roles.REGULATOR, _msgSender())) {
            revert NotAuthorisedToRecall(_msgSender());
        }

        if (recalled[batchId]) {
            revert AlreadyRecalled(batchId);
        }

        // A quarantine can be escalated: the recall replaces it.
        recalled[batchId] = true;
        delete quarantined[batchId];
        delete quarantinedByRegulator[batchId];

        emit BatchRecalled(batchId, _msgSender(), reason);

        registry.setBatchStatus(
            batchId,
            IDrugRegistry.BatchStatus.Recalled
        );
    }

    function quarantineBatch(
        uint256 batchId,
        string calldata reason
    ) external override nonReentrant {
        // A cold-chain hold has a regulator's standing: the manufacturer
        // can't wave away its own excursion.
        bool isRegulator = registry.hasRole(Roles.REGULATOR, _msgSender()) ||
            (_msgSender() == coldChain && coldChain != address(0));
        if (!isRegulator && !_isOwnManufacturer(batchId)) {
            revert NotAuthorisedToQuarantine(_msgSender());
        }

        if (recalled[batchId]) {
            revert BatchIsRecalled(batchId);
        }

        if (quarantined[batchId]) {
            revert AlreadyQuarantined(batchId);
        }

        quarantined[batchId] = true;
        quarantinedByRegulator[batchId] = isRegulator;

        emit BatchQuarantined(batchId, _msgSender(), reason);

        registry.setBatchStatus(
            batchId,
            IDrugRegistry.BatchStatus.Quarantined
        );
    }

    function releaseQuarantine(
        uint256 batchId
    ) external override nonReentrant {
        if (!quarantined[batchId]) {
            revert NotQuarantined(batchId);
        }

        // A regulator can always release. The manufacturer can release only a
        // hold it placed itself, never one a regulator imposed.
        bool allowed = registry.hasRole(Roles.REGULATOR, _msgSender()) ||
            (!quarantinedByRegulator[batchId] && _isOwnManufacturer(batchId));
        if (!allowed) {
            revert NotAuthorisedToQuarantine(_msgSender());
        }

        delete quarantined[batchId];
        delete quarantinedByRegulator[batchId];

        emit QuarantineReleased(batchId, _msgSender());

        registry.setBatchStatus(
            batchId,
            IDrugRegistry.BatchStatus.Active
        );
    }

    function destroyStock(
        uint256 batchId,
        uint256 quantity,
        string calldata reason
    ) external override nonReentrant {
        if (quantity == 0) {
            revert ZeroQuantity();
        }

        // Only dead stock can be written off. Good stock, and stock that is
        // merely quarantined (it may be released, and is evidence), stays put.
        if (!recalled[batchId] && checkExpiry(batchId)) {
            revert StockNotDisposable(batchId);
        }

        _debit(batchId, _msgSender(), quantity, false);
        totalDestroyed[batchId] += quantity;

        destructionLog[batchId].push(
            DestructionRecord(_msgSender(), quantity, uint64(block.timestamp), reason)
        );

        emit StockDestroyed(batchId, _msgSender(), quantity, reason);
    }

    function setReorderThreshold(
        uint256 batchId,
        uint256 threshold
    ) external override {
        if (!registry.batchExists(batchId)) {
            revert BatchNotFound(batchId);
        }

        reorderThreshold[_msgSender()][batchId] = threshold;
        emit ReorderThresholdSet(batchId, _msgSender(), threshold);
    }

    function checkExpiry(
        uint256 batchId
    ) public view override returns (bool valid) {
        return block.timestamp < registry.getExpiry(batchId);
    }

    function isRecalled(
        uint256 batchId
    ) external view override returns (bool) {
        return recalled[batchId];
    }

    function isQuarantined(
        uint256 batchId
    ) external view override returns (bool) {
        return quarantined[batchId];
    }

    function getFacilityStock(
        address facility,
        uint256 batchId
    ) external view override returns (uint256) {
        return facilityStock[facility][batchId];
    }

    function getAffectedHolders(
        uint256 batchId
    ) external view override returns (address[] memory) {
        return holders[batchId];
    }

    function getDispensingLog(
        uint256 batchId
    ) external view override returns (DispenseRecord[] memory) {
        return dispensingLog[batchId];
    }

    function getDestructionLog(
        uint256 batchId
    ) external view override returns (DestructionRecord[] memory) {
        return destructionLog[batchId];
    }

    function getRecallProgress(
        uint256 batchId
    ) external view override returns (RecallProgress memory progress) {
        progress.produced = registry.getBatchDetails(batchId).quantity;
        progress.dispensed = totalDispensed[batchId];
        progress.destroyed = totalDestroyed[batchId];
        progress.outstanding = progress.produced - progress.dispensed - progress.destroyed;
    }

    function getAffectedHoldersCount(
        uint256 batchId
    ) external view override returns (uint256) {
        return holders[batchId].length;
    }

    function getAffectedHoldersPage(
        uint256 batchId,
        uint256 offset,
        uint256 limit
    ) external view override returns (address[] memory page) {
        address[] storage list = holders[batchId];
        (uint256 start, uint256 end) = _window(list.length, offset, limit);
        page = new address[](end - start);
        for (uint256 i = start; i < end; i++) {
            page[i - start] = list[i];
        }
    }

    function getDispensingLogCount(
        uint256 batchId
    ) external view override returns (uint256) {
        return dispensingLog[batchId].length;
    }

    function getDispensingLogPage(
        uint256 batchId,
        uint256 offset,
        uint256 limit
    ) external view override returns (DispenseRecord[] memory page) {
        DispenseRecord[] storage log = dispensingLog[batchId];
        (uint256 start, uint256 end) = _window(log.length, offset, limit);
        page = new DispenseRecord[](end - start);
        for (uint256 i = start; i < end; i++) {
            page[i - start] = log[i];
        }
    }

    /// @dev The [start, end) slice of a list of `total` items for one page.
    ///      Written so a huge `limit` can't overflow.
    function _window(
        uint256 total,
        uint256 offset,
        uint256 limit
    ) private pure returns (uint256 start, uint256 end) {
        if (offset >= total) return (total, total);
        start = offset;
        end = limit > total - offset ? total : offset + limit;
    }

    function getSerials(
        uint256 batchId
    ) external view override returns (SerialSet memory) {
        return serials[batchId];
    }

    function getSerialUse(
        uint256 batchId,
        bytes32 commitment
    ) external view override returns (SerialUse memory) {
        return serialUse[batchId][commitment];
    }

    function getReorderThreshold(
        address facility,
        uint256 batchId
    ) external view override returns (uint256) {
        return reorderThreshold[facility][batchId];
    }
}
