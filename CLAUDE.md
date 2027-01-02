# MedTrace: notes for AI assistants

Drug supply-chain tracking on a public blockchain: eight Solidity contracts
(Hardhat 2), a React app on GitHub Pages, a Cloudflare Worker relayer and a
circom circuit. `README.md` explains the product and the design decisions.

## Source of truth

1. `contracts/interfaces/I<Contract>.sol`: every function signature, event,
   custom error, and the **order checks must fail in**. Contracts implement
   them exactly, and the frontend uses only these ABIs.
2. `README.md`, design decisions: why things are the way they are.

If an interface looks wrong, stop and ask instead of working around it.

## Rules

- **Use the interface's custom errors** (`revert ZeroQuantity();`), never
  `require("text")`. Tests check them with `revertedWithCustomError`.
- **Checks-effects-interactions**, and `nonReentrant` on state-changing
  external functions.
- **Read the caller with `_msgSender()`**, never `msg.sender`: every contract
  trusts the ERC-2771 forwarder.
- **Don't edit deployed contract sources casually.** Even a comment changes
  the bytecode's metadata hash, so the repo would no longer match the
  verified source on the explorers.
- **Never create or commit `.env`**, private keys or RPC URLs.
- **Don't add dependencies** without a reason. Everything must run on free tiers.
- **Never push to `main`.** Branch, open a pull request, merge after CI passes.

## Commands

The npm scripts pass `--config hardhat.config.js` explicitly, which stops
Hardhat picking up a stray config from a parent folder.

```bash
npm test                  # compile + all tests
npm run compile           # compile only, must have no warnings
npm run coverage          # coverage report
npm run node              # local chain
npm run deploy:local && npm run seed:local
cd frontend && npm run dev
```

Tests run on Hardhat's in-process chain and need no `.env`.

## Known gotchas

- Arrays returned from contracts are read-only ethers `Result` objects. Spread
  them before chai `members`/`deep.equal`: `[...(await c.getAffectedHolders(1))]`.
- An error raised inside a mock is asserted against the mock.
- OpenZeppelin's `onlyRole` reverts with `AccessControlUnauthorizedAccount`.
- The forwarder reports only `FailedCall` when an inner call reverts, so
  gasless tests assert that, and the app simulates as the user first.
- Batch IDs start at 1; 0 means "no batch".
- Any script that loads snarkjs must end with `process.exit`, or its worker
  threads keep Node alive.
- TypeScript is pinned to 5 on purpose (version 7 breaks Hardhat 2).
