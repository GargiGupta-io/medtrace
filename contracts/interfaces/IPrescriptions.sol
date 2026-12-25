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
///      Implement as:
///        contract Prescriptions is IPrescriptions, ReentrancyGuard
///        constructor(address registry)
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

    /// @notice The longest a prescription can be valid for.
    function MAX_VALIDITY() external view returns (uint64);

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
    ///      OverPrescribed.
    function recordFill(uint256 rxId, bytes32 claimSecret, uint256 batchId, uint256 quantity, address pharmacy)
        external;

    function getPrescription(uint256 rxId) external view returns (Prescription memory);

    function getFills(uint256 rxId) external view returns (Fill[] memory);

    /// @notice Number of prescriptions issued so far (also the latest rxId). IDs start at 1.
    function prescriptionCount() external view returns (uint256);

    /// @notice One-time wiring, called by the deploy script. Admin only.
    /// @dev Reverts in order: NotAdmin, ZeroAddress, AddressAlreadySet.
    function setInventoryManager(address inventoryManager) external;
}
