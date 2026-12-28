// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IColdChain} from "./interfaces/IColdChain.sol";
import {IDrugRegistry} from "./interfaces/IDrugRegistry.sol";
import {IInventoryManager} from "./interfaces/IInventoryManager.sol";
import {ISupplyChain} from "./interfaces/ISupplyChain.sol";
import {Roles} from "./libraries/Roles.sol";

/// @title ColdChain
/// @notice Signed temperature summaries from registered data loggers, and an
///         automatic hold on any batch that leaves its safe range.
///         Spec: contracts/interfaces/IColdChain.sol.
contract ColdChain is IColdChain, ERC2771Context, EIP712 {
    bytes32 public constant SUMMARY_TYPEHASH = keccak256(
        "Summary(uint256 batchId,uint64 windowStart,uint64 windowEnd,int16 minCentiC,int16 maxCentiC,uint32 count,bytes32 readingsHash)"
    );
    uint64 internal constant CLOCK_SKEW = 5 minutes;
    uint256 internal constant MAX_LABEL_BYTES = 32;

    IDrugRegistry public immutable registry;
    IInventoryManager public immutable inventory;
    ISupplyChain public immutable supply;

    mapping(uint256 => Range) private ranges;
    mapping(address => Sensor) private sensors;
    mapping(uint256 => uint256) public readingCount;
    mapping(uint256 => uint256) public excursionCount;
    mapping(address => mapping(uint256 => uint64)) public lastWindowEnd;

    constructor(address registry_, address inventory_, address supply_, address trustedForwarder)
        ERC2771Context(trustedForwarder)
        EIP712("MedTraceColdChain", "1")
    {
        if (registry_ == address(0) || inventory_ == address(0) || supply_ == address(0)) revert ZeroAddress();
        registry = IDrugRegistry(registry_);
        inventory = IInventoryManager(inventory_);
        supply = ISupplyChain(supply_);
    }

    // -------------------------------------------------------------- set-up

    /// @inheritdoc IColdChain
    function setRange(uint256 batchId, int16 minCentiC, int16 maxCentiC) external {
        if (!registry.batchExists(batchId)) revert BatchNotFound(batchId);
        address caller = _msgSender();
        if (registry.getManufacturer(batchId) != caller || !registry.hasRole(Roles.MANUFACTURER, caller)) revert NotBatchManufacturer(batchId);
        if (ranges[batchId].set) revert RangeAlreadySet(batchId);
        if (minCentiC >= maxCentiC) revert InvalidRange();
        ranges[batchId] = Range(minCentiC, maxCentiC, true);
        emit RangeSet(batchId, minCentiC, maxCentiC);
    }

    /// @inheritdoc IColdChain
    function registerSensor(address sensor, string calldata label) external {
        address caller = _msgSender();
        if (!registry.isRegistered(caller)) revert NotActiveParticipant(caller);
        if (sensor == address(0)) revert ZeroAddress();
        if (sensors[sensor].owner != address(0)) revert SensorAlreadyRegistered(sensor);
        if (bytes(label).length > MAX_LABEL_BYTES) revert LabelTooLong();
        sensors[sensor] = Sensor(caller, label, true);
        emit SensorRegistered(sensor, caller, label);
    }

    /// @inheritdoc IColdChain
    function retireSensor(address sensor) external {
        if (sensors[sensor].owner == address(0)) revert UnknownSensor(sensor);
        if (sensors[sensor].owner != _msgSender()) revert NotSensorOwner(sensor);
        sensors[sensor].active = false;
        emit SensorRetired(sensor);
    }

    // ------------------------------------------------------------- readings

    /// @inheritdoc IColdChain
    function submitReading(Summary calldata s, bytes calldata signature) external returns (bool excursion) {
        address sensor = _checkedSensor(s, signature);
        lastWindowEnd[sensor][s.batchId] = s.windowEnd;
        readingCount[s.batchId]++;
        emit ReadingRecorded(s.batchId, sensor, s.windowStart, s.windowEnd, s.minCentiC, s.maxCentiC, s.count, s.readingsHash);

        Range memory range = ranges[s.batchId];
        excursion = s.minCentiC < range.minCentiC || s.maxCentiC > range.maxCentiC;
        if (excursion) {
            excursionCount[s.batchId]++;
            emit ExcursionDetected(s.batchId, sensor, s.minCentiC, s.maxCentiC, s.windowStart, s.windowEnd);
            // Already on hold, or recalled: the excursion is still on record.
            try inventory.quarantineBatch(s.batchId, "Cold-chain excursion: a data logger recorded a temperature outside the safe range") {} catch {}
        }
    }

    // Every check, in the order the interface gives; returns the signer.
    function _checkedSensor(Summary calldata s, bytes calldata signature) internal view returns (address sensor) {
        ECDSA.RecoverError err;
        (sensor, err, ) = ECDSA.tryRecover(summaryDigest(s), signature);
        if (err != ECDSA.RecoverError.NoError || !sensors[sensor].active) revert UnknownSensor(sensor);
        if (!ranges[s.batchId].set) revert RangeNotSet(s.batchId);
        if (s.windowStart > s.windowEnd || s.windowEnd > block.timestamp + CLOCK_SKEW || s.count == 0 || s.minCentiC > s.maxCentiC) {
            revert InvalidWindow();
        }
        uint64 last = lastWindowEnd[sensor][s.batchId];
        if (last != 0 && s.windowStart < last) revert WindowOverlaps(last);
        address owner = sensors[sensor].owner;
        if (!registry.isRegistered(owner)) revert NotActiveParticipant(owner);
        if (!_hasStake(owner, s.batchId)) revert NoStake(owner, s.batchId);
    }

    function _hasStake(address owner, uint256 batchId) internal view returns (bool) {
        return registry.getManufacturer(batchId) == owner || inventory.getFacilityStock(owner, batchId) > 0 || supply.hasPendingTransfer(batchId, owner);
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IColdChain
    function summaryDigest(Summary calldata s) public view returns (bytes32) {
        return _hashTypedDataV4(
            keccak256(abi.encode(SUMMARY_TYPEHASH, s.batchId, s.windowStart, s.windowEnd, s.minCentiC, s.maxCentiC, s.count, s.readingsHash))
        );
    }

    /// @inheritdoc IColdChain
    function rangeOf(uint256 batchId) external view returns (Range memory) {
        return ranges[batchId];
    }

    /// @inheritdoc IColdChain
    function sensorInfo(address sensor) external view returns (Sensor memory) {
        return sensors[sensor];
    }
}
