// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IColdChain
/// @notice Temperature monitoring for batches that must be kept cold. Each
///         batch's manufacturer sets its safe range once. Data loggers
///         (sensors) belong to a participant and sign a summary of each
///         logging window: the lowest and highest reading, how many readings
///         there were, and a hash of the raw log, which the owner keeps.
///         Anyone may submit a signed summary, so a gateway or relayer can
///         carry it on chain; the signature is what counts. A summary outside
///         the range is an excursion: it is recorded and the batch is put on
///         hold through InventoryManager, which only a regulator can lift.
/// @dev   constructor(address registry, address inventory, address supply, address trustedForwarder)
///
///      Temperatures are hundredths of a degree Celsius (int16, so -327.68
///      to 327.67 °C). Summaries are EIP-712 typed data:
///        Summary(uint256 batchId,uint64 windowStart,uint64 windowEnd,
///                int16 minCentiC,int16 maxCentiC,uint32 count,bytes32 readingsHash)
///      in the domain {name: "MedTraceColdChain", version: "1", chainId,
///      verifyingContract}.
///
///      Abuse: a sensor's owner must have a stake in the batch when a summary
///      lands (its manufacturer, a holder of its stock, or the recipient of a
///      consignment of it), so a participant can't put a rival's batch on hold
///      from a sensor that was never near it. A dishonest holder still could,
///      but they're licensed, named, and the hold is theirs on the ledger.
interface IColdChain {
    // ------------------------------------------------------------------ types

    struct Range {
        int16 minCentiC;
        int16 maxCentiC;
        bool set;
    }

    struct Sensor {
        address owner;
        string label;
        bool active;
    }

    struct Summary {
        uint256 batchId;
        uint64 windowStart;
        uint64 windowEnd;
        int16 minCentiC;
        int16 maxCentiC;
        uint32 count;
        bytes32 readingsHash;
    }

    // ----------------------------------------------------------------- events

    event RangeSet(uint256 indexed batchId, int16 minCentiC, int16 maxCentiC);
    event SensorRegistered(address indexed sensor, address indexed owner, string label);
    event SensorRetired(address indexed sensor);
    event ReadingRecorded(
        uint256 indexed batchId,
        address indexed sensor,
        uint64 windowStart,
        uint64 windowEnd,
        int16 minCentiC,
        int16 maxCentiC,
        uint32 count,
        bytes32 readingsHash
    );
    event ExcursionDetected(uint256 indexed batchId, address indexed sensor, int16 minCentiC, int16 maxCentiC, uint64 windowStart, uint64 windowEnd);

    // ----------------------------------------------------------------- errors

    error ZeroAddress();
    error NotActiveParticipant(address account);
    error BatchNotFound(uint256 batchId);
    error NotBatchManufacturer(uint256 batchId);
    error RangeAlreadySet(uint256 batchId);
    error InvalidRange();
    error SensorAlreadyRegistered(address sensor);
    error LabelTooLong();
    error UnknownSensor(address sensor);
    error NotSensorOwner(address sensor);
    error RangeNotSet(uint256 batchId);
    error InvalidWindow();
    error WindowOverlaps(uint64 lastWindowEnd);
    error NoStake(address owner, uint256 batchId);

    // -------------------------------------------------------------- set-up

    /// @notice Set a batch's safe storage range. Once only.
    /// @dev Its active manufacturer only. Reverts, in order: BatchNotFound,
    ///      NotBatchManufacturer, RangeAlreadySet, InvalidRange (min >= max).
    function setRange(uint256 batchId, int16 minCentiC, int16 maxCentiC) external;

    /// @notice Register a sensor (its signing address) to the caller.
    /// @dev Reverts, in order: NotActiveParticipant(caller), ZeroAddress,
    ///      SensorAlreadyRegistered (ever, even if retired), LabelTooLong (over 32 bytes).
    function registerSensor(address sensor, string calldata label) external;

    /// @notice Stop accepting a sensor's summaries, for a lost or broken logger.
    /// @dev Reverts, in order: UnknownSensor, NotSensorOwner.
    function retireSensor(address sensor) external;

    // ------------------------------------------------------------- readings

    /// @notice Record a sensor's signed window summary. Works while the
    ///         network is paused: safety data shouldn't wait.
    /// @dev The sensor is recovered from the signature. Reverts, in order:
    ///      UnknownSensor (unregistered, retired, or a bad signature), RangeNotSet,
    ///      InvalidWindow (start after end, end over 5 minutes in the future,
    ///      count 0, or min above max), WindowOverlaps (starts before the
    ///      sensor's last window on this batch ended), NotActiveParticipant(owner),
    ///      NoStake.
    ///      On an excursion, also tries to quarantine the batch; that it's
    ///      already on hold or recalled doesn't stop the reading being recorded.
    /// @return excursion Whether the window went outside the range.
    function submitReading(Summary calldata summary, bytes calldata signature) external returns (bool excursion);

    // ------------------------------------------------------------------ views

    function rangeOf(uint256 batchId) external view returns (Range memory);

    function sensorInfo(address sensor) external view returns (Sensor memory);

    function readingCount(uint256 batchId) external view returns (uint256);

    function excursionCount(uint256 batchId) external view returns (uint256);

    function lastWindowEnd(address sensor, uint256 batchId) external view returns (uint64);

    /// @notice The EIP-712 digest a sensor signs for this summary.
    function summaryDigest(Summary calldata summary) external view returns (bytes32);
}
