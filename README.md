# MedTrace: Blockchain-Based Drug Supply-Chain Tracking

Blockchain Technology (DSE 4408), Manipal Institute of Technology.

Three Solidity contracts that track every drug batch from manufacture to
dispensing, with role-based access, on-chain expiry enforcement and
single-transaction recall. Deployed to Ethereum Sepolia.

---

## Setup

You need Node 22, Git, VS Code (with the Solidity extension by Nomic
Foundation; VS Code will suggest it when you open the folder) and MetaMask.

```bash
git clone https://github.com/GargiGupta-io/medtrace.git
cd medtrace
nvm use          # switches to Node 22
npm install
npm test
```

If `npm test` shows **3 passing**, you're set up.

You do **not** need Sepolia test ETH. Everything until week 7 runs on a local
Hardhat chain with 20 accounts holding 10,000 fake ETH each.

---

## Who owns what

| Member | Role | Owns |
|---|---|---|
| Gargi Gupta | Project Lead & System Architect | `contracts/interfaces/`, `contracts/libraries/`, config, deployment, frontend, integration tests, docs |
| Khush Patel | Smart Contract Developer, Registry | `contracts/DrugRegistry.sol`, `test/registry.test.js` |
| Pranav Arora | Smart Contract Developer, Supply Chain | `contracts/SupplyChain.sol`, `test/supplychain.test.js` |
| Ronit Rao | Smart Contract Developer, Inventory | `contracts/InventoryManager.sol`, `test/inventory.test.js` |
| Tarun Harish | Benchmarking Lead (Hyperledger Caliper) | `caliper/` |
| Sahil Vats | Benchmarking, supporting Tarun | `caliper/` |

**Your interface file is your spec.** Every function, event, error, struct
and revert condition is written in `contracts/interfaces/I<YourContract>.sol`.
Start your contract like this:

```solidity
contract DrugRegistry is IDrugRegistry, AccessControl, ReentrancyGuard {
```

and the compiler will tell you every function you still need to write.

---

## Rules

1. **Never edit `contracts/interfaces/` or `contracts/libraries/`.**
   If you need a change, ask Gargi. The other two contracts are built against
   those files, so a silent change breaks someone else's code.
2. **Only edit files you own.** That's how we avoid merge conflicts.
3. **Write tests for your own contract**, including every revert in your
   interface file. Target is 90% statement coverage (`npm run coverage`).
4. **Never commit `.env`** or any private key. It's in `.gitignore`; keep it there.
5. **Use the custom errors** from the interface, not `require` strings. Tests
   check them with `revertedWithCustomError`.

---

## Daily workflow

```bash
git checkout main
git pull
git checkout -b feat/registry        # or feat/supplychain, feat/inventory
# ...write code...
npm test
git add contracts/DrugRegistry.sol test/registry.test.js
git commit -m "add registerBatch with manufacturer check"
git push -u origin feat/registry
```

Then open a pull request on GitHub. Tests run automatically; one approval to
merge. Pull `main` again before starting anything new.

---

## How the three contracts talk to each other

| Caller | Calls | Why |
|---|---|---|
| DrugRegistry | `SupplyChain.initialiseCustody` | Give the manufacturer custody of a new batch |
| SupplyChain | `DrugRegistry.isRegistered`, `hasRole` | Check sender, recipient and route |
| SupplyChain | `InventoryManager.isRecalled`, `checkExpiry`, `getFacilityStock` | Pre-transfer checks |
| SupplyChain | `InventoryManager.updateStock` | Move units (dispatch, accept, return) |
| InventoryManager | `DrugRegistry.hasRole`, `getBatchDetails` | Pharmacy check, expiry date, who may recall |
| InventoryManager | `DrugRegistry.setBatchStatus` | Mark a batch recalled |

Each contract stores the addresses of the others. Calls that change state
(`initialiseCustody`, `updateStock`, `setBatchStatus`) only accept the one
contract allowed to make them.

**Testing your contract before the others exist:** use the ready-made mocks
in `contracts/mocks/` (they must live under `contracts/`, because that is the
only folder Hardhat compiles). Each has only the functions your contract
calls, plus setters to shape the test. Step-by-step guides for each
developer are in `docs/guides/`.

---

## Design decisions (refining the synopsis)

These tighten the design in synopsis §7. The interfaces are the final word.

1. **A batch can be split across facilities.** A distributor can send 500 of
   a 10,000-unit batch to one pharmacy and 300 to another. So custody is
   tracked as stock per facility in InventoryManager. The synopsis's
   `getCurrentHolder` is replaced by `getAffectedHolders`, which returns
   every facility still holding units. That's also what recall needs.
2. **Transfers use escrow.** `transferCustody` moves units into the
   SupplyChain contract; `acceptConsignment` releases them to the recipient.
   Stock can't be dispatched twice, and units in transit show up during a recall.
3. **Nothing gets stuck.** Added `rejectConsignment` (recipient refuses) and
   `cancelTransfer` (sender withdraws). Both always work, even on a recalled
   batch, so stock can always be returned.
4. **One admin list.** It lives in DrugRegistry. The other two contracts
   ask the registry who the admin is.
5. **Expiry is computed, never stored.** A stored "expired" flag can't flip
   itself when the date passes, so expiry is always `block.timestamp < expiryDate`.
6. **`transferCustody` takes a `location`**, because the synopsis's
   `TransferRecord` includes one.
7. **Allowed routes.** Manufacturer to distributor or pharmacy; distributor
   to distributor or pharmacy. Pharmacies dispense, never send. Regulators
   never hold stock.
8. **Per-pack codes stop cloned QR codes (v3).** A batch-level QR code can
   be copied onto any number of fake packs. A manufacturer can instead give
   every pack its own random secret. Only fingerprints of the secrets go
   public: the list is on IPFS, and the chain holds its Merkle root. A
   pharmacy scans each pack as it dispenses it, which reveals the secret,
   proves it holds the real pack, and uses the code up. A copy of that code
   then shows "already dispensed at X on date" on the verify page, and can't
   be dispensed again. Before its first sale, a copied code is
   indistinguishable from the real one; printing codes under a scratch panel
   or inside the seal narrows that window. Unused codes can be withdrawn if
   the code file is lost before printing.
9. **Anonymous recall reports (zero-knowledge, v4).** After a recall, the
   regulator needs to know how many patients actually got the batch, and
   whether anyone had a reaction. Patients shouldn't have to identify
   themselves to say so. Each prescription fill adds a leaf,
   `Poseidon(Poseidon(key), batchId)`, to a Merkle tree kept on chain. The
   `key` is derived from the patient's QR code and never goes on chain. The
   patient's browser then proves with a Groth16 proof
   (`circuits/recall_report.circom`, about 9,900 constraints, under a second
   to prove) that one leaf is theirs and names the batch. The proof reveals
   only the batch, the kind of report and a nullifier, which stops the same
   prescription reporting the same thing twice. Anyone can submit the proof,
   so a patient without a wallet hands it to the regulator. Limits: the
   pharmacy saw the QR code, so it could link a report to the prescription
   it filled. A pharmacy could also add fake leaves, but only one per real
   fill. The trusted setup was run by one party (`npm run build:zk`), which
   is fine for a demo; production would use a multi-party ceremony. Cost:
   16 Poseidon hashes add about 0.5M gas to each fill (about 0.9M in all),
   and a report costs about 0.29M. The generated verifier is GPL-3.0, from
   snarkjs's template.

10. **A static event index instead of an indexing service.** Pages build
   their state from contract events, and the free public read RPC
   (publicnode) keeps logs for only the last few thousand blocks, so the
   public pages lost the history within a day of a deploy.
   `frontend/scripts/build-index.mjs` reads every event once from a keyless
   archive endpoint (Tenderly's public gateway, 1,400 blocks a query), with
   each block's timestamp, and writes `public/index/<chainId>.json`. CI
   rebuilds it on every push and every hour, starting from the published copy
   so it only reads the new blocks. The site loads the index first and asks
   the RPC only for blocks after it: one or two requests instead of dozens.
   Only blocks 12 or more below the tip go in, so a reorganisation can't leave
   a stale event. No account, server or subgraph to keep running; the cost is
   up to an hour before a new event moves from "read live" to "indexed",
   which the site doesn't notice.

11. **Encrypted batch documents (v5).** QA certificates are public on
   purpose, but much of a batch's paperwork isn't: lab results, invoices,
   deviation reports. `DocumentVault` attaches such files to a batch without
   exposing them. The file is AES-256-GCM encrypted in the uploader's browser
   (`frontend/src/lib/vault.js`, ethers and WebCrypto only) and only the
   ciphertext goes to IPFS. Each participant's document key is a secp256k1
   pair derived from a wallet signature over a fixed message, so nothing has
   to be stored and the same wallet gets the same key on any device; its
   public half is published on chain. The file key is wrapped for each
   reader (ECDH with a throwaway key, HKDF-SHA-256, AES-GCM: 93 bytes) and
   stored in a `DocumentShared` event. The uploader can later share with
   more participants by re-wrapping the key, without touching the file. After
   decrypting, the browser checks the file against a keccak256 hash recorded
   on chain, so a swapped file on IPFS is caught. Limits: access can't be
   revoked, since a reader may have kept a copy; who can read which document
   is public, what it says is not; and anyone who gets a participant to sign
   the key message on another site can read their documents, which the
   message warns about. Attaching a document costs about 0.3M gas.

12. **Cold-chain monitoring with signed data loggers (v5).** Insulin and
   vaccines spoil outside 2–8 °C, and a recall after the fact is too late.
   `ColdChain` lets a batch's manufacturer set its storage range once.
   Loggers are registered to a participant, and each signs (EIP-712) a summary
   of every logging window: lowest and highest reading, how many, and a hash
   of the raw log, which the owner keeps. One signature an hour instead of one
   per reading keeps it at about 104k gas a window. Anyone can carry a signed
   summary on chain, so a gateway or relayer can do it. A window outside the
   range is an excursion: it's recorded, and the contract puts the batch on
   hold through InventoryManager with a regulator's standing, so the
   manufacturer can't lift its own excursion (about 182k gas). Windows from
   one logger can't overlap, which stops replays. A logger's owner must have
   a stake in the batch (its maker, a holder, or the recipient of a consignment
   of it), so nobody can hold a rival's batch from a logger that was never
   near it. The verification page shows patients the record and a chart. In
   the app, a browser can play a data logger for the demo. Limits: the
   readings are only as honest as the logger hardware, and a dishonest holder
   could still report a false excursion, though under their own name.

13. **Gasless calls through an ERC-2771 forwarder and a free relayer (v5).**
   A pharmacist shouldn't need to buy ETH to dispense, and a patient
   shouldn't need a wallet at all to report. Every contract trusts
   `MedTraceForwarder` (OpenZeppelin's `ERC2771Forwarder`), fixed at
   deployment so nobody can later swap in a forwarder that forges callers, and
   reads the caller with `_msgSender()`. The app's `RelayedSigner`
   (`frontend/src/lib/relay.js`) turns each transaction into an EIP-712
   request the wallet signs for free. It first simulates the call as the
   wallet, because the forwarder hides revert reasons, so errors still read
   normally. It then posts the request to the relayer, a Cloudflare Worker
   (`relayer/`, free tier) that submits it and pays. The relayer can't act
   for anyone (the forwarder checks signature, nonce and deadline), so what it
   guards is its own ETH: it relays only for registered participants and
   admins, only to MedTrace contracts, only calls that succeed in simulation,
   and at most 60 a day per signer. Patients' anonymous reports go to
   `/report`, which checks the proof by simulating, at most 10 a day per
   internet address. Limits: the relayer sees a reporting patient's IP
   address (handing the report to someone else avoids that), and it is one
   operator, though a down relayer only means paying your own fee (the
   header's Gasless switch).

14. **A risk watch with an AI briefing, where the AI never scores.** A
   regulator watching hundreds of batches needs to know where to look first.
   The scoring is plain rules over the public ledger (`frontend/src/lib/risk.js`),
   each worth fixed points with its reason in words, so any score can be
   checked by hand:
   - Batches: temperature excursions, anonymous reaction reports, refused or
     uncollected consignments, recalled stock still unaccounted for, holds,
     and stock close to expiry.
   - Participants: consignments of theirs that were refused, recalled stock
     they still hold, excursions on their loggers, and consignments they let
     lapse.

   On request, the relayer's `/analyse` endpoint asks a Workers AI model
   (free tier, `@cf/google/gemma-4-26b-a4b-it`, JSON-schema output) to order
   the findings and suggest a next step for each. It sees only the findings,
   and any subject it names that wasn't in them is dropped, so it can't invent
   a batch. Labels come from the findings, not the model. Limits: the rules
   are a starting point, not a trained model, and the briefing is a draft for
   an inspector to check, which the page says.

---

## Benchmarking with Hyperledger Caliper (Tarun, Sahil)

Caliper fires hundreds of transactions at the contracts and reports
transactions per second, latency and failures. It is the evidence for the
synopsis outcome "transactions confirm within the normal block interval".
It lives in `caliper/` with its own dependencies (Caliper 0.6.0, the last
release with an Ethereum connector, plus web3 1.3.0), so it never clashes
with Hardhat.

```bash
cd caliper && npm install                          # once
npm run node                                       # repo root, terminal 1: local chain
cd caliper && BLOCK_TIME_MS=12000 npm run setup    # terminal 2: deploy, register workers, write configs
npm run bench                                      # both parts, then caliper/results/
```

**Why setup exists.** Caliper normally deploys contracts itself, but only
with no constructor arguments and no wiring between contracts. Ours need
both. So `setup` deploys with our own script, funds one account per Caliper
worker (shared accounts make nonces collide), writes the addresses and ABIs
into `networks/`, and Caliper runs with deployment skipped.
It also switches the node from instant blocks to a fixed block time
(2 s by default; `BLOCK_TIME_MS=12000 npm run setup` matches Sepolia and is
the setting for the final report).

A Caliper worker can only sign as one account, and our steps need
different roles, so it runs in two parts with two sets of worker accounts
(`caliper/accounts.js`):

| Part | Workers are | Rounds |
|---|---|---|
| `bdims-manufacturers.yaml` | manufacturers | `registerBatch` (touches all three contracts), `transferCustody` to a pharmacy, `flagRecall`, reads `getBatchDetails` and `getCustodyHistory` |
| `bdims-pharmacies.yaml` | pharmacies | `acceptConsignment` of what part 1 dispatched, `dispenseDrug` |

Setup registers every worker with its role from the admin account, uses the
interface ABIs (so any implementation works), and sets a fixed gas limit per
method in `scripts/setup.js`. If a round fails with "out of gas", raise that
number and rerun setup. Keep both yaml files on the same worker count:
manufacturer worker N dispatches to pharmacy worker N.

**Results** (real contracts, 12 s blocks like Sepolia, 29 Oct 2026): all
2,750 transactions succeeded, none failed. Writes averaged 6 to 9 s from
submission to confirmation, inside one 12 s block; reads took under 0.01 s.
`npm run bench` ends by writing `caliper/results/summary.json` and copying
both HTML reports there; the developer page shows them.

## Frontend (Gargi)

React 18 + Vite + Tailwind, talking to the contracts through Ethers.js. It
uses **only the interface ABIs** (`frontend/src/abi/`, copied by
`npm run sync-abi`), so it works with any implementation of them, and it
reads contract addresses from `deployments/<network>.json`.

What you see depends on the role the registry gives your wallet address:

| Screen | Who | What it does |
|---|---|---|
| Manufacturer | MANUFACTURER | Register batches, live stock, dispatch, cancel transfers in transit, custody trail, recall |
| Distributor | DISTRIBUTOR | Accept or reject incoming consignments, forward stock, cancel transfers in transit, custody trail |
| Pharmacy | PHARMACY | Accept or reject consignments, dispense, reorder levels, alerts for recalled, expiring and low stock, dispensing record |
| Regulator | REGULATOR | Every batch on the network with search and status filters, who holds each one, recall any batch, recall history, units of unsafe stock still held |
| Admin | ADMIN (the deployer) | Onboard participants, change a participant's role, revoke access |
| Verify a medicine | Anyone, no wallet | Enter a batch number (or open `#/verify/<batch>`): genuine, not recognised, recalled or expired, with the custody trail |
| Developer | Anyone | `#/dev`: every test case with its result, coverage per contract, deployed addresses with Etherscan links, and the Caliper benchmark |

Run it locally:

```bash
npm run node                     # terminal 1: local chain
npm run deploy:local             # terminal 2: deploy the contracts
npm run seed:local               # demo participants, batches and transfers
cd frontend && npm install && npm run dev
```

Open the printed address. On the local chain you can pick **"act as a local
test account"** (no wallet needed), or connect MetaMask: add the network
`http://127.0.0.1:8545`, chain ID 31337, and import a key printed by
`npm run node`. `scripts/seed.js` lists which account plays which role;
accounts #6 to #9 are left unregistered for onboarding during a demo.
If MetaMask complains about nonces after restarting the node, use
Settings → Advanced → Clear activity tab data.

### QA certificates on IPFS

Each batch stores the CID of its QA certificate. A CID is a fingerprint of
the file's exact bytes, so anyone who fetches it knows it hasn't been
swapped. Two ways to get one, both through Pinata (free tier):

- **In the app:** "Register a batch" has an upload button. The manufacturer
  pastes their own Pinata key (Files: Write); it is saved only in their
  browser, and "Forget it" removes it. The key is never part of the built
  site, because anything in the site ships to every visitor.
- **In the terminal:** `npm run upload:cert -- certificate.pdf` uses
  `PINATA_JWT` from `.env` and prints the CID.

Files are uploaded as **public**, so the verification page can link to them
through `https://gateway.pinata.cloud/ipfs/<cid>` (set `VITE_IPFS_GATEWAY` to
use another gateway). Not ipfs.io: it now refuses plain requests.

### Developer page and hosting

The site is published to GitHub Pages by `.github/workflows/pages.yml` on
every push to `main`. Before building, the workflow runs `npm run report`,
which runs the tests and coverage and writes `frontend/public/dev-report.json`
(`scripts/build-dev-report.js`). The developer page shows only that file, so
its numbers are always those of the published commit. To see it locally, run
`npm run report` in the repo root, then start the frontend and open `#/dev`.

The hosted site reads the live Sepolia contracts from
`deployments/sepolia.json`, and the benchmark from `caliper/results/`. The
workflow also runs hourly to refresh the event index (design note 10); to
build it locally, run `node scripts/build-index.mjs` in `frontend/`.

### Gasless relayer

`relayer/` is a Cloudflare Worker that pays for gasless calls (design note
13). It runs on the free tier and needs a fresh wallet holding a little
test ETH; that wallet is the only thing it can lose.

```bash
cd relayer && npm install
npx wrangler login
npx wrangler kv namespace create LIMITS     # put the id in wrangler.toml
npx wrangler secret put RELAYER_KEY         # paste the relayer wallet's key
npm run deploy                              # prints the Worker's URL
```

Then set the repository variable `RELAYER_URL` to that URL (Settings →
Secrets and variables → Actions → Variables) and the site offers gasless on
the next publish. Locally, put `VITE_RELAYER_URL=...` in `frontend/.env.local`.
`GET /health` shows the relayer's address and balance. The same Worker
writes the risk watch's briefings (`POST /analyse`, design note 14) through
its Workers AI binding; that needs no key and spends no ETH. Set
`WRANGLER_SEND_METRICS=false` to keep wrangler from sending usage telemetry.

## Deployment (Gargi)

```bash
npx hardhat node                 # terminal 1
npm run deploy:local             # terminal 2
```

For Sepolia, copy `.env.example` to `.env`, fill it in, then
`npm run deploy:sepolia`, `npm run verify:sepolia` and the seed below. It
writes `deployments/sepolia.json` for the frontend. Base Sepolia works the same
way (see the next section).

**Live on two testnets, v5 since 28 Dec 2026, source verified on both
explorers.** v5 adds encrypted documents, cold-chain monitoring and gasless
calls (design notes 11–13). Every contract trusts its chain's forwarder.

Ethereum Sepolia (from block 12429592):

| Contract | Address |
|---|---|
| DrugRegistry | [`0x0659fbEE6690ad1496d1AAc656eD6B5200BfF182`](https://sepolia.etherscan.io/address/0x0659fbEE6690ad1496d1AAc656eD6B5200BfF182#code) |
| SupplyChain | [`0xA48D3b7c79E8896B850B3955b42c2e0c83dEBEeD`](https://sepolia.etherscan.io/address/0xA48D3b7c79E8896B850B3955b42c2e0c83dEBEeD#code) |
| InventoryManager | [`0x92b297B7064146d3b241373572eD045CCefD7fE0`](https://sepolia.etherscan.io/address/0x92b297B7064146d3b241373572eD045CCefD7fE0#code) |
| Prescriptions | [`0x906c7b7d386B614B6a7b41B73A23Fca552D9a973`](https://sepolia.etherscan.io/address/0x906c7b7d386B614B6a7b41B73A23Fca552D9a973#code) |
| DocumentVault | [`0x42e4fcED96aD794c7EF91b4219bb58de9a9d0C17`](https://sepolia.etherscan.io/address/0x42e4fcED96aD794c7EF91b4219bb58de9a9d0C17#code) |
| ColdChain | [`0x099E81bb7429179237519653dab7a3Cb27Dab255`](https://sepolia.etherscan.io/address/0x099E81bb7429179237519653dab7a3Cb27Dab255#code) |
| MedTraceForwarder | [`0x7CD7e6Ca9fbDE068e0C83c9d43c3e6fEf85aF5e9`](https://sepolia.etherscan.io/address/0x7CD7e6Ca9fbDE068e0C83c9d43c3e6fEf85aF5e9#code) |
| RecallReportVerifier | [`0xBF548433674A3114D713A37DF8A1C5c047bA89A6`](https://sepolia.etherscan.io/address/0xBF548433674A3114D713A37DF8A1C5c047bA89A6#code) |
| PoseidonT3 (library) | [`0x8E4Fd5f29812c6687736DAD280BD8cdbD3a9ea3F`](https://sepolia.etherscan.io/address/0x8E4Fd5f29812c6687736DAD280BD8cdbD3a9ea3F#code) |

Base Sepolia, layer 2 (from block 77677690):

| Contract | Address |
|---|---|
| DrugRegistry | [`0xA4240e03bBAd7c5b9F96329E025e6D2E402E78c2`](https://sepolia.basescan.org/address/0xA4240e03bBAd7c5b9F96329E025e6D2E402E78c2#code) |
| SupplyChain | [`0xf22BcDF94574cF065Ea3ae993F01f583366A35d9`](https://sepolia.basescan.org/address/0xf22BcDF94574cF065Ea3ae993F01f583366A35d9#code) |
| InventoryManager | [`0xd83D39cF70Bf2217DFF527525DAF45473255938A`](https://sepolia.basescan.org/address/0xd83D39cF70Bf2217DFF527525DAF45473255938A#code) |
| Prescriptions | [`0x2c0D336c0986426048653a195A9c1D0B6EC92d09`](https://sepolia.basescan.org/address/0x2c0D336c0986426048653a195A9c1D0B6EC92d09#code) |
| DocumentVault | [`0xb0015eB0840fA040A8f080De3CD9AADab545b870`](https://sepolia.basescan.org/address/0xb0015eB0840fA040A8f080De3CD9AADab545b870#code) |
| ColdChain | [`0xd84a3A23c77F30659D7C654212Cf4D97A4E8F189`](https://sepolia.basescan.org/address/0xd84a3A23c77F30659D7C654212Cf4D97A4E8F189#code) |
| MedTraceForwarder | [`0x51743Bf5173B42faeA13AC00Ded619021Bdd7047`](https://sepolia.basescan.org/address/0x51743Bf5173B42faeA13AC00Ded619021Bdd7047#code) |
| RecallReportVerifier | [`0x9Fe1F93e460f3434258f16a760Fb16CB928A1862`](https://sepolia.basescan.org/address/0x9Fe1F93e460f3434258f16a760Fb16CB928A1862#code) |
| PoseidonT3 (library) | [`0xd28079F2135feC460DA19591c539A075c6021C7C`](https://sepolia.basescan.org/address/0xd28079F2135feC460DA19591c539A075c6021C7C#code) |

The gasless relayer and risk briefings run at
`https://medtrace-relayer.medtrace-relayer.workers.dev` (`/health` shows
its balance on each chain).

Older deployments are still on chain and readable, but the app no longer
points at them: v4 of 26 Dec 2026 (DrugRegistry
[`0x9bD83707…5075`](https://sepolia.etherscan.io/address/0x9bD83707d2541b7eF87ffF7b3510C01caE465075#code)),
v3 from earlier the same day (DrugRegistry
[`0x4967fBF1…3B6`](https://sepolia.etherscan.io/address/0x4967fBF1E1fb434B4B4dFaDA11E41f8de400F3B6#code)),
v2 of 27 Nov 2026 (DrugRegistry
[`0xA78150FA…c6B9`](https://sepolia.etherscan.io/address/0xA78150FA0f5a4BB5001D741aE5049a4DB62cc6B9#code))
and v1 of 29 Oct 2026 (DrugRegistry
[`0x51743Bf5…7047`](https://sepolia.etherscan.io/address/0x51743Bf5173B42faeA13AC00Ded619021Bdd7047#code)).

Demo data came from `npm run seed:sepolia`: five fictional participants
marked "(demo)", one per role, and three batches whose certificates are demo
PDFs on IPFS. Batch 1 went through three custody hops and was partly
dispensed, batch 2 is in transit, and batch 3, insulin, was put on hold by
its data logger's excursion and then recalled. Both testnets have the same
demo, under the same five demo wallets. The participants'
test-wallet keys are in `.env.demo-wallets.json` (gitignored); import one
into MetaMask to use that dashboard.

**Security scan.** [Slither](https://github.com/crytic/slither) on the three
contracts reported no high or medium findings. Three of its four low notes
are expiry comparisons with `block.timestamp`, which is expected: expiry is
measured in days, so a validator shifting the clock by seconds changes
nothing. The fourth, InventoryManager's constructor not checking for a zero
address, is fixed in v2.

**Upgrades and redeploys.** The contracts aren't upgradeable, on purpose:
nobody, including the admin, can swap the code under a recorded batch. The
wiring between them is set once (`setSupplyChain`, `setInventoryManager`,
`setPrescriptions`, each announced by an event), and InventoryManager's addresses are immutable
and checked non-zero. A fix therefore means deploying them all again with
`npm run deploy:sepolia`. The script writes a new `deployments/sepolia.json`,
and the frontend follows it on its next build. Batches recorded on the old
deployment stay readable there forever; they are not migrated. 

---

### Base Sepolia (layer 2)

The same contracts also deploy to Base Sepolia, an OP Stack rollup settling
to Sepolia, where a 0.9M-gas prescription fill costs a fraction of a cent.
The deployer key is the same; its ETH comes over Base's official bridge from
Sepolia. Then `npm run deploy:base-sepolia`, verify with `--network
baseSepolia` (the same Etherscan key), and `npm run seed:base-sepolia`. The
app lists Base Sepolia wherever it lists networks, offers to add it to
MetaMask, and the event index covers it. The public pages keep reading
Sepolia.

## Timeline

| Weeks | Milestone |
|---|---|
| 1–2 | M1: Architecture and interfaces frozen |
| 3–4 | M2: DrugRegistry and SupplyChain working locally |
| 5–6 | M3: All three contracts at 90% coverage |
| 7–8 | M4: Live on Sepolia, first dashboard connected |
| 9–10 | M5: All role interfaces complete |
| 11–12 | M6: Integrated, acceptance tests passing |
| 13–14 | M7: Deliverables submitted |
