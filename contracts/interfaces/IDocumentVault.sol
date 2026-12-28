// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title IDocumentVault
/// @notice Private paperwork attached to a batch: lab results, shipping
///         invoices, deviation reports. The file itself is encrypted in the
///         uploader's browser and stored on IPFS; this contract records which
///         batch it belongs to, a hash of the plaintext, and a copy of the
///         file's key wrapped for each participant allowed to read it.
/// @dev   constructor(address registry, address trustedForwarder)
///
///      Encryption (frontend/src/lib/vault.js), with no extra dependencies:
///        - Each participant derives a secp256k1 key pair from a wallet
///          signature over a fixed message, so it can be re-derived on any
///          device, and publishes the 33-byte compressed public key here.
///        - A document is AES-256-GCM encrypted under a random key. For each
///          reader, an ephemeral key pair does ECDH with the reader's public
///          key, HKDF-SHA-256 turns the shared secret into a wrapping key, and
///          AES-GCM wraps the document key. The wrapped key (33-byte ephemeral
///          public key, 12-byte IV, 48-byte ciphertext) goes in an event.
///
///      Limits: access can be granted but not taken back, since a reader may
///      already have the file. Who can read which document is public; what it
///      says is not.
///
///      Calls may come through the trusted ERC-2771 forwarder, so a relayer
///      can pay the gas; the signer is the caller either way.
interface IDocumentVault {
    // ------------------------------------------------------------------ types

    struct Document {
        uint256 batchId;
        address uploader;
        string cid; // IPFS CID of the encrypted file
        bytes32 contentHash; // keccak256 of the plaintext, checked after decrypting
        string kind; // short label, such as "Lab results"
        uint64 attachedAt;
    }

    // ----------------------------------------------------------------- events

    event EncryptionKeySet(address indexed account, bytes publicKey);
    event DocumentAttached(uint256 indexed docId, uint256 indexed batchId, address indexed uploader, string cid, bytes32 contentHash, string kind);
    event DocumentShared(uint256 indexed docId, address indexed reader, bytes wrappedKey);

    // ----------------------------------------------------------------- errors

    error Paused();
    error NotActiveParticipant(address account);
    error InvalidPublicKey();
    error BatchNotFound(uint256 batchId);
    error EmptyCid();
    error KindTooLong();
    error EmptyContentHash();
    error NoReaders();
    error TooManyReaders();
    error LengthMismatch();
    error NoEncryptionKey(address reader);
    error InvalidWrappedKey();
    error AlreadyShared(uint256 docId, address reader);
    error DocumentNotFound(uint256 docId);
    error NotUploader(uint256 docId);

    // ------------------------------------------------------------------- keys

    /// @notice Publish (or replace) the caller's encryption public key.
    /// @dev Reverts, in order: Paused, NotActiveParticipant(caller),
    ///      InvalidPublicKey (not 33 bytes starting 0x02 or 0x03).
    ///      Replacing a key doesn't re-wrap old documents: they stay readable
    ///      only with the old key, which the same signature re-derives.
    function setEncryptionKey(bytes calldata publicKey) external;

    /// @notice The account's published public key, or empty bytes.
    function encryptionKey(address account) external view returns (bytes memory);

    // -------------------------------------------------------------- documents

    /// @notice Attach an encrypted document to a batch and share it.
    /// @dev Reverts, in order: Paused, NotActiveParticipant(caller),
    ///      BatchNotFound, EmptyCid, KindTooLong (over 32 bytes),
    ///      EmptyContentHash, then the sharing checks of shareDocument.
    ///      The caller should include themselves as a reader.
    /// @return docId Starting at 1.
    function attachDocument(
        uint256 batchId,
        string calldata cid,
        bytes32 contentHash,
        string calldata kind,
        address[] calldata readers,
        bytes[] calldata wrappedKeys
    ) external returns (uint256 docId);

    /// @notice Give more participants the document's key.
    /// @dev Only the uploader. Reverts, in order: Paused, DocumentNotFound,
    ///      NotUploader, NoReaders, TooManyReaders (over 20), LengthMismatch,
    ///      then per reader: NotActiveParticipant(reader),
    ///      NoEncryptionKey(reader), InvalidWrappedKey (not 93 bytes),
    ///      AlreadyShared.
    function shareDocument(uint256 docId, address[] calldata readers, bytes[] calldata wrappedKeys) external;

    // ------------------------------------------------------------------ views

    function documentCount() external view returns (uint256);

    /// @dev Reverts DocumentNotFound.
    function getDocument(uint256 docId) external view returns (Document memory);

    function canRead(uint256 docId, address account) external view returns (bool);

    /// @notice Every document attached to the batch, oldest first.
    function documentsOf(uint256 batchId) external view returns (uint256[] memory);
}
