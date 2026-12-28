// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IInventoryManager
/// @notice Stock, expiry and recall. Tracks how much is where, and enforces
///         the rules about what may be dispensed.
/// @dev Owner: Ronit Rao.
///
///      Implement as:
///        contract InventoryManager is IInventoryManager, ReentrancyGuard
///        constructor(address registry, address supplyChain, address trustedForwarder)
///      Both addresses are immutable and checked non-zero (ZeroAddress). There
///      is no upgrade path: a fix means redeploying all three contracts and
///      pointing the app at the new deployment manifest.
///
///      This contract is the stock LEDGER. updateStock() does bookkeeping
///      only. Transfer policy (routes, expiry, recall) belongs to SupplyChain,
///      which is the only caller of updateStock().
///
///      Recall is the headline feature of the project. flagRecall() sets one
///      flag that SupplyChain and dispenseDrug() both read, so the freeze is
///      network-wide in the same block.
interface IInventoryManager {
    // ------------------------------------------------------------------ types

    struct DispenseRecord {
        address pharmacy;
        uint256 quantity;
        uint64 timestamp;
    }

    /// @dev One write-off of recalled or expired stock.
    struct DestructionRecord {
        address holder;
        uint256 quantity;
        uint64 timestamp;
        string reason;
    }

    /// @dev Where every unit of a batch has gone. produced = dispensed +
    ///      destroyed + outstanding, always. During a recall, outstanding is
    ///      the number still to be found.
    struct RecallProgress {
        uint256 produced;
        uint256 dispensed;
        uint256 destroyed;
        uint256 outstanding;
    }

    /// @dev Per-pack serials for one batch (anti-clone).
    ///      Each pack carries a random secret `s` in its QR code. Only its
    ///      commitment c = keccak256(abi.encodePacked(s)) is ever published:
    ///      the full list of commitments sits on IPFS at `listCid`, and the
    ///      chain stores the Merkle root over leaves
    ///      keccak256(bytes.concat(keccak256(abi.encode(batchId, c)))),
    ///      sorted-pair hashing as in OpenZeppelin's MerkleProof.
    ///      Dispensing reveals `s`, proving the pharmacy holds the real pack,
    ///      and burns c, so a copy of that code is caught on its next scan.
    struct SerialSet {
        bytes32 root;
        uint64 count; // packs serialised; at most the batch quantity
        uint64 used; // packs dispensed by serial so far
        string listCid;
    }

    /// @dev When and where one serial was dispensed. pharmacy == 0: unused.
    struct SerialUse {
        address pharmacy;
        uint64 timestamp;
    }

    // ----------------------------------------------------------------- events

    event StockUpdated(uint256 indexed batchId, address indexed from, address indexed to, uint256 quantity);
    event DrugDispensed(uint256 indexed batchId, address indexed pharmacy, uint256 quantity);
    event BatchRecalled(uint256 indexed batchId, address indexed issuedBy, string reason);
    event LowStockAlert(uint256 indexed batchId, address indexed facility, uint256 remaining, uint256 threshold);
    /// @dev Emitted once per batch, by the first dispenseDrug or updateStock
    ///      that happens within 30 days of expiry. (View functions can't emit,
    ///      so checkExpiry can't.)
    event ExpiryWarning(uint256 indexed batchId, uint64 expiryDate);
    event BatchQuarantined(uint256 indexed batchId, address indexed issuedBy, string reason);
    event QuarantineReleased(uint256 indexed batchId, address indexed releasedBy);
    event ReorderThresholdSet(uint256 indexed batchId, address indexed facility, uint256 threshold);
    event SerialsRegistered(uint256 indexed batchId, bytes32 root, uint64 count, string listCid);
    event SerialsWithdrawn(uint256 indexed batchId);
    event PrescriptionOnlySet(uint256 indexed batchId);
    event PrescriptionsSet(address prescriptions);
    event ColdChainSet(address coldChain);
    event SerialDispensed(uint256 indexed batchId, bytes32 indexed commitment, address indexed pharmacy);
    event StockDestroyed(uint256 indexed batchId, address indexed holder, uint256 quantity, string reason);

    // ----------------------------------------------------------------- errors

    error CallerNotSupplyChain(address caller);
    error NotPharmacy(address caller);
    error NotAuthorisedToRecall(address caller);
    error InsufficientStock(uint256 batchId, address facility, uint256 available, uint256 requested);
    error BatchIsExpired(uint256 batchId);
    error BatchIsRecalled(uint256 batchId);
    error AlreadyRecalled(uint256 batchId);
    error ZeroQuantity();
    error ZeroAddress();
    error BatchNotFound(uint256 batchId);
    error BatchIsQuarantined(uint256 batchId);
    error AlreadyQuarantined(uint256 batchId);
    error NotQuarantined(uint256 batchId);
    /// @dev Only the batch's active manufacturer or a regulator may quarantine;
    ///      a quarantine a regulator imposed can only be lifted by a regulator.
    error NotAuthorisedToQuarantine(address caller);
    /// @dev Stock can be destroyed only once its batch is recalled or expired.
    error StockNotDisposable(uint256 batchId);
    error NotBatchManufacturer(address caller);
    error SerialsAlreadySet(uint256 batchId);
    error InvalidSerialSet(uint256 batchId);
    error DispensingStarted(uint256 batchId);
    /// @dev A serialised batch can only be dispensed pack by pack, with codes.
    error SerialsRequired(uint256 batchId);
    error SerialsNotSet(uint256 batchId);
    error SerialsInUse(uint256 batchId);
    error NotAdmin(address caller);
    error AddressAlreadySet();
    /// @dev The batch is prescription-only: use dispensePrescribed / dispenseSerialisedPrescribed.
    error PrescriptionRequired(uint256 batchId);
    error AlreadyPrescriptionOnly(uint256 batchId);
    error PrescriptionsNotSet();
    error LengthMismatch();
    /// @dev The code isn't one of this batch's packs: forged, or another batch's.
    error InvalidSerial(uint256 batchId, bytes32 commitment);
    /// @dev The code was used before. One of the two packs is a copy.
    error SerialAlreadyDispensed(uint256 batchId, bytes32 commitment, address pharmacy, uint64 timestamp);
    /// @dev The network is paused (DrugRegistry.paused()). Recall, quarantine
    ///      and destruction still work; dispensing doesn't.
    error Paused();

    // ---------------------------------------------------------------- actions

    /// @notice Move `quantity` units of a batch from one account to another.
    ///         Callable ONLY by the SupplyChain contract.
    /// @dev from == address(0) means new stock (initial custody).
    ///      Otherwise debit `from` (reverts InsufficientStock) and credit `to`.
    ///      Keep the holders list in sync: add on first credit, remove when a
    ///      balance hits zero, so getAffectedHolders() is always exact.
    ///      Emits StockUpdated, plus LowStockAlert if `from` drops below its
    ///      reorder threshold.
    ///      Reverts: CallerNotSupplyChain, ZeroQuantity, InsufficientStock.
    function updateStock(uint256 batchId, address from, address to, uint256 quantity) external;

    /// @notice Dispense units to a patient. PHARMACY role only.
    /// @dev Reverts in order: Paused, NotPharmacy, ZeroQuantity, BatchIsRecalled,
    ///      BatchIsQuarantined, BatchIsExpired, SerialsRequired,
    ///      PrescriptionRequired, InsufficientStock.
    ///      Then debit, append a DispenseRecord, emit DrugDispensed (and
    ///      LowStockAlert / ExpiryWarning where they apply).
    function dispenseDrug(uint256 batchId, uint256 quantity) external;

    /// @notice Register per-pack serials for a batch. Its own active manufacturer only, once.
    /// @dev Must happen before any unit is dispensed, so every dispense of a
    ///      serialised batch is accounted for by serial.
    ///      Reverts in order: NotBatchManufacturer, SerialsAlreadySet, InvalidSerialSet (zero root, zero count, count
    ///      above the batch quantity, or empty listCid), DispensingStarted.
    function registerSerials(uint256 batchId, bytes32 root, uint64 count, string calldata listCid) external;

    /// @notice Make a batch prescription-only from now on. Its own active
    ///         manufacturer only; one-way.
    /// @dev Reverts in order: NotBatchManufacturer, AlreadyPrescriptionOnly.
    function setPrescriptionOnly(uint256 batchId) external;

    /// @notice Dispense against a prescription, by quantity.
    /// @dev Same checks and order as dispenseDrug except PrescriptionRequired,
    ///      then PrescriptionsNotSet. After the stock moves, calls
    ///      Prescriptions.recordFill, whose checks (wrong drug, expired, wrong
    ///      claim, over-prescribed...) revert the whole dispense. `reportLeaf`
    ///      is passed through for the patient's anonymous recall reports (see
    ///      IPrescriptions.recordFill).
    function dispensePrescribed(uint256 batchId, uint256 quantity, uint256 rxId, bytes32 claimSecret, uint256 reportLeaf)
        external;

    /// @notice Dispense against a prescription, pack by scanned pack.
    /// @dev dispenseSerialised's checks and order, then PrescriptionsNotSet,
    ///      then Prescriptions.recordFill as in dispensePrescribed.
    function dispenseSerialisedPrescribed(
        uint256 batchId,
        bytes32[] calldata secrets,
        bytes32[][] calldata proofs,
        uint256 rxId,
        bytes32 claimSecret,
        uint256 reportLeaf
    ) external;

    /// @notice One-time wiring to the Prescriptions contract. Admin only.
    /// @dev Reverts in order: NotAdmin, ZeroAddress, AddressAlreadySet.
    function setPrescriptions(address prescriptions) external;

    /// @notice One-time wiring to the ColdChain contract (v5), which may put a
    ///         batch on hold when a data logger records an excursion. Its holds
    ///         count as a regulator's: only a regulator can lift them.
    /// @dev Admin only. Reverts in order: NotAdmin, ZeroAddress, AddressAlreadySet.
    function setColdChain(address coldChain) external;

    function coldChain() external view returns (address);

    function isPrescriptionOnly(uint256 batchId) external view returns (bool);

    /// @notice Take a batch's pack codes back, for when the code file was lost
    ///         before printing. Its own active manufacturer only, and only while
    ///         no code has been used: nothing burnt, nothing to clone.
    /// @dev Reverts in order: NotBatchManufacturer, SerialsNotSet, SerialsInUse.
    ///      Afterwards the batch dispenses by quantity again, and can be
    ///      serialised afresh if nothing has been dispensed at all.
    function withdrawSerials(uint256 batchId) external;

    /// @notice Dispense one pack per secret: the pharmacy scans each pack's code.
    /// @dev Same checks and order as dispenseDrug (quantity = secrets.length),
    ///      then LengthMismatch, SerialsNotSet, PrescriptionRequired, and per pack
    ///      InvalidSerial or SerialAlreadyDispensed, then InsufficientStock.
    ///      Emits SerialDispensed per pack, then DrugDispensed for the total.
    function dispenseSerialised(uint256 batchId, bytes32[] calldata secrets, bytes32[][] calldata proofs) external;

    /// @notice Freeze a batch across the whole network.
    /// @dev Caller must be the batch's original manufacturer AND still hold
    ///      MANUFACTURER (a revoked manufacturer can't recall), OR hold REGULATOR.
    ///      Works on an Active or Quarantined batch (a quarantine can be
    ///      escalated; the quarantine flag is cleared). A recall is final.
    ///      Sets the recall flag, calls registry.setBatchStatus(batchId, Recalled),
    ///      emits BatchRecalled.
    ///      Reverts: NotAuthorisedToRecall, AlreadyRecalled.
    function flagRecall(uint256 batchId, string calldata reason) external;

    /// @notice Put a batch on hold while a suspected problem is investigated.
    /// @dev Same freeze as a recall (no transfers, no dispensing) but it can
    ///      be lifted. Caller: the batch's active manufacturer, a regulator, or
    ///      the ColdChain contract (whose holds only a regulator can lift).
    ///      Calls registry.setBatchStatus(batchId, Quarantined), emits BatchQuarantined.
    ///      Reverts in order: NotAuthorisedToQuarantine, BatchIsRecalled, AlreadyQuarantined.
    function quarantineBatch(uint256 batchId, string calldata reason) external;

    /// @notice Lift a quarantine. The batch goes back to Active.
    /// @dev A regulator may always release. The manufacturer may release only
    ///      a quarantine it imposed itself.
    ///      Reverts in order: NotQuarantined, NotAuthorisedToQuarantine.
    function releaseQuarantine(uint256 batchId) external;

    /// @notice Write off msg.sender's own units of a recalled or expired batch.
    /// @dev Any account holding units may call it, even a revoked one, so dead
    ///      stock never sits on the books. Appends a DestructionRecord and
    ///      emits StockDestroyed.
    ///      Reverts in order: ZeroQuantity, StockNotDisposable, InsufficientStock.
    function destroyStock(uint256 batchId, uint256 quantity, string calldata reason) external;

    /// @notice Set the low-stock level for msg.sender's own facility.
    /// @dev Reverts BatchNotFound for an unknown batch. Emits ReorderThresholdSet.
    function setReorderThreshold(uint256 batchId, uint256 threshold) external;

    // ------------------------------------------------------------------ views

    /// @return valid True if block.timestamp is still before the expiry date.
    function checkExpiry(uint256 batchId) external view returns (bool valid);

    function isRecalled(uint256 batchId) external view returns (bool);

    function isQuarantined(uint256 batchId) external view returns (bool);

    function getFacilityStock(address facility, uint256 batchId) external view returns (uint256);

    /// @notice Every account still holding units of this batch, including the
    ///         SupplyChain contract itself if units are in transit.
    function getAffectedHolders(uint256 batchId) external view returns (address[] memory);

    function getDispensingLog(uint256 batchId) external view returns (DispenseRecord[] memory);

    function getDestructionLog(uint256 batchId) external view returns (DestructionRecord[] memory);

    // Paged reads. A popular batch can reach thousands of holders and
    // dispensing records; these keep every call bounded. An offset past the
    // end returns an empty array, and the page is clipped at the end.

    function getAffectedHoldersCount(uint256 batchId) external view returns (uint256);

    function getAffectedHoldersPage(uint256 batchId, uint256 offset, uint256 limit)
        external
        view
        returns (address[] memory);

    function getDispensingLogCount(uint256 batchId) external view returns (uint256);

    function getDispensingLogPage(uint256 batchId, uint256 offset, uint256 limit)
        external
        view
        returns (DispenseRecord[] memory);

    /// @notice How much of a batch has been dispensed, destroyed, or is still out there.
    function getRecallProgress(uint256 batchId) external view returns (RecallProgress memory);

    function getReorderThreshold(address facility, uint256 batchId) external view returns (uint256);

    /// @notice A batch's serial set; root == 0 when it isn't serialised.
    function getSerials(uint256 batchId) external view returns (SerialSet memory);

    /// @notice Whether a pack's code has been used, and where. For the public verify page.
    function getSerialUse(uint256 batchId, bytes32 commitment) external view returns (SerialUse memory);
}
