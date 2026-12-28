// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC2771Context} from "@openzeppelin/contracts/metatx/ERC2771Context.sol";
import {IDocumentVault} from "./interfaces/IDocumentVault.sol";
import {IDrugRegistry} from "./interfaces/IDrugRegistry.sol";

/// @title DocumentVault
/// @notice Encrypted batch paperwork and the keys to read it.
///         Spec: contracts/interfaces/IDocumentVault.sol.
contract DocumentVault is IDocumentVault, ERC2771Context {
    uint256 internal constant PUBLIC_KEY_BYTES = 33; // compressed secp256k1
    uint256 internal constant WRAPPED_KEY_BYTES = 93; // ephemeral key 33 + IV 12 + AES-GCM(32-byte key) 48
    uint256 internal constant MAX_KIND_BYTES = 32;
    uint256 internal constant MAX_READERS = 20;

    IDrugRegistry public immutable registry;

    uint256 public documentCount;
    mapping(uint256 => Document) private documents;
    mapping(uint256 => mapping(address => bool)) private readers;
    mapping(uint256 => uint256[]) private byBatch;
    mapping(address => bytes) private keys;

    constructor(address registry_, address trustedForwarder) ERC2771Context(trustedForwarder) {
        registry = IDrugRegistry(registry_);
    }

    modifier live() {
        if (registry.paused()) revert Paused();
        _;
    }

    function _requireActive(address account) internal view {
        // isRegistered is false for a revoked participant.
        if (!registry.isRegistered(account)) revert NotActiveParticipant(account);
    }

    // ------------------------------------------------------------------- keys

    /// @inheritdoc IDocumentVault
    function setEncryptionKey(bytes calldata publicKey) external live {
        address caller = _msgSender();
        _requireActive(caller);
        if (publicKey.length != PUBLIC_KEY_BYTES || (publicKey[0] != 0x02 && publicKey[0] != 0x03)) revert InvalidPublicKey();
        keys[caller] = publicKey;
        emit EncryptionKeySet(caller, publicKey);
    }

    /// @inheritdoc IDocumentVault
    function encryptionKey(address account) external view returns (bytes memory) {
        return keys[account];
    }

    // -------------------------------------------------------------- documents

    /// @inheritdoc IDocumentVault
    function attachDocument(
        uint256 batchId,
        string calldata cid,
        bytes32 contentHash,
        string calldata kind,
        address[] calldata readers_,
        bytes[] calldata wrappedKeys
    ) external live returns (uint256 docId) {
        address caller = _msgSender();
        _requireActive(caller);
        if (!registry.batchExists(batchId)) revert BatchNotFound(batchId);
        if (bytes(cid).length == 0) revert EmptyCid();
        if (bytes(kind).length > MAX_KIND_BYTES) revert KindTooLong();
        if (contentHash == bytes32(0)) revert EmptyContentHash();

        docId = ++documentCount;
        documents[docId] = Document(batchId, caller, cid, contentHash, kind, uint64(block.timestamp));
        byBatch[batchId].push(docId);
        emit DocumentAttached(docId, batchId, caller, cid, contentHash, kind);
        _share(docId, readers_, wrappedKeys);
    }

    /// @inheritdoc IDocumentVault
    function shareDocument(uint256 docId, address[] calldata readers_, bytes[] calldata wrappedKeys) external live {
        if (docId == 0 || docId > documentCount) revert DocumentNotFound(docId);
        if (documents[docId].uploader != _msgSender()) revert NotUploader(docId);
        _share(docId, readers_, wrappedKeys);
    }

    function _share(uint256 docId, address[] calldata readers_, bytes[] calldata wrappedKeys) internal {
        if (readers_.length == 0) revert NoReaders();
        if (readers_.length > MAX_READERS) revert TooManyReaders();
        if (readers_.length != wrappedKeys.length) revert LengthMismatch();
        for (uint256 i = 0; i < readers_.length; i++) {
            address reader = readers_[i];
            _requireActive(reader);
            if (keys[reader].length == 0) revert NoEncryptionKey(reader);
            if (wrappedKeys[i].length != WRAPPED_KEY_BYTES) revert InvalidWrappedKey();
            if (readers[docId][reader]) revert AlreadyShared(docId, reader);
            readers[docId][reader] = true;
            emit DocumentShared(docId, reader, wrappedKeys[i]);
        }
    }

    // ------------------------------------------------------------------ views

    /// @inheritdoc IDocumentVault
    function getDocument(uint256 docId) external view returns (Document memory) {
        if (docId == 0 || docId > documentCount) revert DocumentNotFound(docId);
        return documents[docId];
    }

    /// @inheritdoc IDocumentVault
    function canRead(uint256 docId, address account) external view returns (bool) {
        return readers[docId][account];
    }

    /// @inheritdoc IDocumentVault
    function documentsOf(uint256 batchId) external view returns (uint256[] memory) {
        return byBatch[batchId];
    }
}
