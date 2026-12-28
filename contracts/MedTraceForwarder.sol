// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC2771Forwarder} from "@openzeppelin/contracts/metatx/ERC2771Forwarder.sol";

/// @title MedTraceForwarder
/// @notice The trusted ERC-2771 forwarder for gasless calls. A participant
///         signs a request (EIP-712) in their wallet for free; a relayer
///         submits it and pays the gas; the target contract sees the signer,
///         not the relayer, as the caller. OpenZeppelin's forwarder checks the
///         signature, nonce and deadline, so a relayer can't forge, replay or
///         alter a request, only decline to send it.
contract MedTraceForwarder is ERC2771Forwarder {
    constructor() ERC2771Forwarder("MedTraceForwarder") {}
}
