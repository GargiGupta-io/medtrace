// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IPrescriptions
/// @notice Prescriptions issued on chain by licensed prescribers, filled by
///         pharmacies through InventoryManager, with a receipt of exactly which
///         batch filled each one.
/// @dev No patient identity is stored. The patient's copy of a prescription
///      (a QR code) carries the prescription ID and a random secret; the chain
///      keeps only claimHash = keccak256(abi.encodePacked(secret)). A pharmacy
///      must present the secret to fill, so it can't fill prescriptions it has
///      never been shown. The fills double as the patient's dispensing receipt:
///      if a batch is recalled, anyone holding the prescription code can see
///      that their medicine came from it.
///
///      Anonymous recall reports. Each fill also appends a leaf,
///      Poseidon(Poseidon(key), batchId), to a Merkle tree of depth
///      REPORT_TREE_DEPTH. `key` is derived from the patient's QR code and never
///      goes on chain. Later the patient can prove in zero knowledge
///      (circuits/recall_report.circom) that one of the leaves is theirs and
///      names a batch, and file a report about that batch ("I was given it",
///      "I had a reaction") without revealing which prescription, fill or
///      pharmacy it came from. The nullifier Poseidon(key, batchId, kind) stops
///      the same prescription filing the same kind of report about the same
///      batch twice. The pharmacy computes the leaf from the QR code; the
///      contract can't check it, so a pharmacy could add leaves it controls,
///      but only one per real fill it makes.
///
///      Implement as:
///        contract Prescriptions is IPrescriptions, ReentrancyGuard
///        constructor(address registry, address reportVerifier, address trustedForwarder)
///      with the PoseidonT3 library from poseidon-solidity linked in.
interface IPrescriptions {
    struct Prescription {
        address prescriber;
        uint64 issuedAt;
        uint64 expiresAt;
        bool cancelled;
        uint256 quantity; // units prescribed, across all fills
        uint256 dispensed; // units filled so far
        bytes32 claimHash;
        string drugName; // must equal the filling batch's drugName exactly
    }

    /// @dev One fill: which batch, how many units, where and when.
    struct Fill {
        uint256 batchId;
        uint256 quantity;
        address pharmacy;
        uint64 timestamp;
    }

    event PrescriptionIssued(uint256 indexed rxId, address indexed prescriber, string drugName, uint256 quantity, uint64 expiresAt);
    event PrescriptionCancelled(uint256 indexed rxId, address indexed by);
    event PrescriptionFilled(
        uint256 indexed rxId, uint256 indexed batchId, address indexed pharmacy, uint256 quantity, uint256 remaining
    );
    event InventoryManagerSet(address inventoryManager);
    /// @dev A fill's leaf entered the report tree. `root` is the tree's root
    ///      after it, which becomes a valid root to prove against.
    event ReportLeafAdded(uint256 indexed index, uint256 leaf, uint256 root);
    /// @dev An anonymous report. Nothing in it links to a prescription.
    event RecallReported(uint256 indexed batchId, uint8 indexed kind, uint256 nullifier);

    error ZeroAddress();
    error NotAdmin(address caller);
    error AddressAlreadySet();
    error Paused();
    error NotPrescriber(address caller);
    /// @dev Zero quantity, empty or over-long drug name, zero claimHash, or an
    ///      expiry not in (now, now + MAX_VALIDITY].
    error InvalidPrescription();
    error PrescriptionNotFound(uint256 rxId);
    error NotYourPrescription(address caller);
    error PrescriptionIsCancelled(uint256 rxId);
    error PrescriptionExpired(uint256 rxId, uint64 expiresAt);
    error WrongClaim(uint256 rxId);
    error WrongDrug(uint256 rxId, uint256 batchId);
    error OverPrescribed(uint256 rxId, uint256 remaining, uint256 requested);
    error CallerNotInventory(address caller);
    /// @dev Zero, or not below the SNARK scalar field.
    error InvalidReportLeaf();
    error ReportTreeFull();
    error InvalidReportKind(uint8 kind);
    error UnknownReportRoot(uint256 root);
    error ReportAlreadyFiled(uint256 nullifier);
    error InvalidReportProof();

    /// @notice The longest a prescription can be valid for.
    function MAX_VALIDITY() external view returns (uint64);

    /// @notice Report kinds: the patient was given the batch, or had a reaction to it.
    function REPORT_RECEIVED() external view returns (uint8);
    function REPORT_REACTION() external view returns (uint8);

    /// @notice Height of the report tree: room for 2^16 fills.
    function REPORT_TREE_DEPTH() external view returns (uint256);

    /// @notice Issue a prescription. PRESCRIBER role only, not while paused.
    /// @dev Reverts in order: Paused, NotPrescriber, InvalidPrescription.
    function issuePrescription(string calldata drugName, uint256 quantity, uint64 expiresAt, bytes32 claimHash)
        external
        returns (uint256 rxId);

    /// @notice Withdraw a prescription. Its own prescriber only. Works while paused.
    /// @dev Reverts in order: PrescriptionNotFound, NotYourPrescription, PrescriptionIsCancelled.
    function cancelPrescription(uint256 rxId) external;

    /// @notice Record a fill. Callable ONLY by InventoryManager, inside the
    ///         dispense that hands the units over, so a fill always matches a
    ///         real dispense of `quantity` units from `batchId`.
    /// @dev Reverts in order: CallerNotInventory, PrescriptionNotFound,
    ///      PrescriptionIsCancelled, PrescriptionExpired, WrongClaim, WrongDrug,
    ///      OverPrescribed, InvalidReportLeaf, ReportTreeFull.
    function recordFill(
        uint256 rxId,
        bytes32 claimSecret,
        uint256 batchId,
        uint256 quantity,
        address pharmacy,
        uint256 reportLeaf
    ) external;

    /// @notice File an anonymous report about a batch. Anyone can submit it
    ///         (the patient, or the regulator on their behalf): the proof is
    ///         what counts, not the sender. Works while paused.
    /// @param a, b, c  The Groth16 proof, in the verifier's argument order.
    /// @dev Reverts in order: InvalidReportKind, UnknownReportRoot,
    ///      ReportAlreadyFiled, InvalidReportProof.
    function submitReport(
        uint256 batchId,
        uint8 kind,
        uint256 root,
        uint256 nullifier,
        uint256[2] calldata a,
        uint256[2][2] calldata b,
        uint256[2] calldata c
    ) external;

    /// @notice The report tree's current root.
    function reportRoot() external view returns (uint256);

    /// @notice Whether `root` was the report tree's root after some fill.
    function isKnownReportRoot(uint256 root) external view returns (bool);

    /// @notice Leaves in the report tree so far.
    function reportLeafCount() external view returns (uint256);

    /// @notice Reports filed about a batch, by kind.
    function reportCount(uint256 batchId, uint8 kind) external view returns (uint256);

    function isNullifierUsed(uint256 nullifier) external view returns (bool);

    function getPrescription(uint256 rxId) external view returns (Prescription memory);

    function getFills(uint256 rxId) external view returns (Fill[] memory);

    /// @notice Number of prescriptions issued so far (also the latest rxId). IDs start at 1.
    function prescriptionCount() external view returns (uint256);

    /// @notice One-time wiring, called by the deploy script. Admin only.
    /// @dev Reverts in order: NotAdmin, ZeroAddress, AddressAlreadySet.
    function setInventoryManager(address inventoryManager) external;
}
