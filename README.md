# MedTrace

**Tracks every pack of medicine from the factory to the patient, on a public
blockchain.** Anyone can check a medicine without an account. A recall reaches
every pack in one transaction. Patients can report a reaction without saying
who they are.

**[Open the live app](https://gargigupta-io.github.io/medtrace/)** ·
[check a recalled insulin batch](https://gargigupta-io.github.io/medtrace/#/verify/3) ·
[public recall bulletin](https://gargigupta-io.github.io/medtrace/#/recalls)

Live on Ethereum Sepolia and Base Sepolia (a layer-2 rollup). The smart
contracts' source code is verified on both block explorers. Nothing costs
money to run: hosting, relaying and AI all use free tiers.

---

## The problem

Fake and spoiled medicines reach patients because no party along the supply
chain can see the whole of it. A manufacturer's paperwork stops at the
distributor's door, a pharmacy can't tell a cloned box from a real one, and
a recall works by phone calls and spreadsheets. Patients don't learn that
their own medicine was recalled until someone tells them.

MedTrace puts each step on one shared ledger, readable by everyone and
editable only by whoever is allowed to perform that step.

## What each person can do

| Who | What MedTrace gives them |
|---|---|
| **Manufacturer** | Registers a batch with its QA certificate on IPFS, issues a unique code for every pack, sets the storage temperature, dispatches stock and recalls a batch in one step. |
| **Distributor** | Accepts or refuses incoming consignments, forwards stock on, and can cancel a shipment while it's still in transit. |
| **Pharmacy** | Scans each pack as it's handed over, fills prescriptions against the exact batch on the shelf, and is alerted to recalled, expiring and low stock. |
| **Prescriber** | Writes a prescription on chain and gives the patient a QR code. The patient's name is never stored. |
| **Patient** (no wallet) | Scans a pack to see whether it's genuine, where it has been and how it was stored. Scans a prescription to see whether their medicine was recalled. Reports a reaction anonymously. |
| **Regulator** | Sees every batch and who holds it, places holds and recalls, follows a recall until every unit is accounted for, and gets a risk watch that says where to look first. |
| **Admin** | Onboards participants, changes or revokes their roles, and can pause the whole network in an emergency. |

## What's in it

- **Tracking at the level of each pack, not just the batch.** Every pack
  gets its own secret code, and only a fingerprint of each code is
  published. A pharmacy uses the code up when it dispenses the pack, so a
  copied code shows "already dispensed at X on date".
- **Recalls that finish.** A recall freezes every unit of a batch, wherever
  it is, including stock in transit. Unsafe units can only go back to the
  manufacturer or be written off. The public recall bulletin shows how many
  units are still unaccounted for.
- **Cold-chain monitoring.** Data loggers sign hourly temperature summaries.
  A reading outside the safe range puts the batch on hold automatically,
  with a regulator's authority, so the manufacturer can't lift it. Patients
  see a temperature chart on the verify page.
- **Anonymous reaction reports, using zero-knowledge proofs.** A patient's
  browser proves they were given the recalled batch without revealing which
  prescription, pharmacy or person the report came from. No wallet is needed.
- **Encrypted batch documents.** Lab results and invoices are encrypted in
  the uploader's browser. Only the encrypted file goes to IPFS, and only the
  participants the uploader chose can open it.
- **Gasless.** Participants sign requests for free, and a relayer pays the
  transaction fees, so a pharmacist never has to buy cryptocurrency.
- **An AI-assisted risk watch.** Plain, checkable rules score each batch and
  participant. An optional AI briefing ranks the findings and suggests a next
  step for each, but it can't add a score or invent a batch.
- **Layer 2.** The same contracts run on Base Sepolia, where filling a
  prescription costs a fraction of a cent.

## How it's built

```
 Browser (React app on GitHub Pages)
   │  reads: static event index (rebuilt hourly by CI) + public RPC
   │  writes: wallet ──► Cloudflare Worker relayer ──► MedTraceForwarder
   ▼
 DrugRegistry ─── SupplyChain ─── InventoryManager ─── Prescriptions
   (roles,          (custody,        (stock, holds,       (prescriptions,
    batches,         escrowed         recalls, expiry)     ZK report tree)
    pause)           transfers)
                         ColdChain ──► holds a batch on an excursion
                         DocumentVault (encrypted files on IPFS)
```

| Contract | Responsibility |
|---|---|
| `DrugRegistry` | Participants and their roles, batches and their certificates, per-pack code roots, the emergency pause. |
| `SupplyChain` | Custody: escrowed transfers that are accepted, refused, cancelled or lapse, and the full custody trail. |
| `InventoryManager` | Stock per facility, expiry, holds, recalls, returns and write-offs. |
| `Prescriptions` | Prescriptions, fills and the Merkle tree that anonymous reports prove against. |
| `RecallReportVerifier` | The Groth16 verifier for the report circuit (`circuits/recall_report.circom`). |
| `ColdChain` | Signed data-logger summaries, storage ranges and automatic excursion holds. |
| `DocumentVault` | Encrypted documents attached to a batch, and the key wrapped for each reader. |
| `MedTraceForwarder` | The ERC-2771 forwarder that every contract trusts for gasless calls. |

**Stack:**
- Contracts: Solidity 0.8.26, OpenZeppelin 5 and Hardhat.
- Zero-knowledge reports: circom and snarkjs, with Groth16 proofs and Poseidon hashes.
- App: React, Vite, Tailwind and ethers 6.
- Services: IPFS through Pinata, and a Cloudflare Worker with Workers AI as the relayer.
- Hosting and indexing: GitHub Pages and GitHub Actions.

## Try it

**On the live site, with no wallet:**
- Open [batch 3](https://gargigupta-io.github.io/medtrace/#/verify/3), an insulin batch. Its data logger caught a spike to 12.6 °C, which put the batch on hold automatically, and the regulator then recalled it.
- Open the [recall bulletin](https://gargigupta-io.github.io/medtrace/#/recalls).

**As a participant:** the demo network has five fictional companies, one for
each role. Import one of their test wallets into MetaMask and that company's
dashboard opens. Gasless is on by default, so the wallet needs no ETH.

**Locally:**

```bash
git clone https://github.com/GargiGupta-io/medtrace.git && cd medtrace
npm install
npm test                        # 296 tests
npm run node                    # terminal 1: local chain
npm run deploy:local && npm run seed:local      # terminal 2
cd frontend && npm install && npm run dev
```

On the local chain, pick **"act as a local test account"** to try every role
without a wallet. `scripts/seed.js` lists which account plays which role.

---

## Design decisions

1. **A batch can be split across facilities.** Stock is tracked per
   facility, not as a single "current holder". A distributor can send 500
   units to one pharmacy and 300 to another, and a recall finds every
   facility still holding units.
2. **Transfers use escrow.** Dispatched units move into the SupplyChain
   contract and are released only when the recipient accepts them. Stock
   can't be sent twice, and units in transit still show up in a recall.
3. **Nothing gets stuck.** A recipient can refuse a consignment and a sender
   can cancel one. Both always work, even on a recalled batch, so stock can
   always be returned.
4. **Expiry is computed, never stored.** A stored "expired" flag can't flip
   itself when the date passes, so expiry is always `block.timestamp < expiryDate`.
5. **Fixed routes.** A manufacturer sends to a distributor or a pharmacy, and
   a distributor sends to a distributor or a pharmacy. Pharmacies dispense
   and never send. Regulators never hold stock.
6. **Not upgradeable, on purpose.** Nobody, the admin included, can swap the
   code under a recorded batch. The contracts are wired together once, and
   each wiring is announced by an event. A fix means redeploying all of them.
   The old deployments stay readable forever.
7. **Per-pack codes stop cloned QR codes.** A QR code for a whole batch can
   be copied onto any number of fake packs. Instead, each pack gets a random
   secret. The list of fingerprints of those secrets goes to IPFS, and the
   chain holds its Merkle root. Scanning a pack at dispensing reveals its
   secret and uses the code up.
   - **Limit:** before its first sale, a copied code looks the same as the
     real one. Printing codes under a scratch panel narrows that window.
8. **Anonymous recall reports (zero-knowledge).** After a recall, the
   regulator needs to know how many patients got the batch and whether
   anyone had a reaction, without patients identifying themselves.
   - **How it works:**
     - Each prescription fill adds a leaf, `Poseidon(Poseidon(key), batchId)`,
       to an on-chain Merkle tree. The `key` is derived from the patient's QR
       code and never goes on chain.
     - The patient's browser proves with Groth16 that one leaf is theirs. The
       circuit has about 9,900 constraints and proves in under a second.
     - The proof reveals only the batch, the kind of report and a nullifier
       that blocks duplicate reports.
   - **Limits:**
     - The pharmacy saw the QR code, so it could link a report to the fill.
     - The trusted setup was run by one party, which is acceptable for a demo
       only.
   - **Cost:** about 0.9M gas to fill a prescription and 0.29M gas per report.
9. **A static event index instead of an indexing service.** Free public RPC
   endpoints throw away old logs, so the pages lost their history within a
   day.
   - **How it works:**
     - CI reads every event once from an archive endpoint and publishes it as
       a JSON file alongside the site.
     - The index is rebuilt hourly, and each run reads only the new blocks.
     - The site loads the index, then asks the RPC only for newer blocks.
   - **What it costs:** there's no server or subgraph to keep running. New
     events reach the index up to an hour later, and until then the site
     reads them live from the RPC.
10. **Encrypted documents.** Files are encrypted in the browser with
   AES-256-GCM.
   - **How keys work:**
     - Each participant's document key pair is derived from a wallet
       signature, so nothing has to be stored and the same key works on any
       device.
     - The file key is wrapped separately for each reader (ECDH, HKDF, then
       AES-GCM). Sharing with someone new re-wraps the key without touching
       the file.
     - A hash recorded on chain catches a file swapped on IPFS.
   - **Limits:**
     - Access can't be revoked.
     - Who can read a document is public, though its contents are not.
11. **Cold chain with signed data loggers.** Each logger signs one EIP-712
   summary per hour: the lowest reading, the highest, how many readings, and
   a hash of the raw log. Signing once an hour instead of once per reading
   keeps the cost at about 104k gas a window.
   - **On an excursion:** the batch goes on hold with a regulator's
     authority, which costs about 182k gas.
   - **Safeguards:**
     - Logging windows can't overlap, which stops replays.
     - A logger's owner must have a stake in the batch, so nobody can freeze
       a rival's stock.
12. **Gasless through ERC-2771.** Every contract trusts one forwarder, fixed
   at deployment. The app turns each transaction into a signed request, after
   first simulating it as the user so that error messages stay readable.
   - **What the relayer does:** a Cloudflare Worker checks the request and
     pays the fee. It can't act for anyone, because the forwarder checks
     signature, nonce and deadline.
   - **What it protects:** its own ETH. It relays only for registered
     participants and only to MedTrace contracts, up to 60 calls a day per
     signer and 10 anonymous reports a day per IP address.
   - **If it's down:** users can switch gasless off and pay their own fee.
13. **The AI never scores.** Risk scores come from fixed rules, each with its
   reason written out, so anyone can check them by hand.
   - **The briefing:** written by `gemma-4-26b-a4b-it` on Workers AI. It sees
     only the findings, its answer is constrained to a JSON schema, and any
     batch or participant it names that wasn't in the findings is dropped.
   - **The page labels it** a draft for an inspector to check.

---

## Measured results

Measured on 2 Jan 2027 with `npm run measure` and `npm run measure:live`.
The raw figures are in [`docs/measurements/`](docs/measurements/).

**What each action costs.** The gas figures come from one realistic run
through every action, on the real contracts wired as they are in production.
Each action is measured on its second occurrence, because the first of
anything writes fresh storage and costs more. Dollar figures price that gas
at the day's mainnet rates: ETH at $1,523, Ethereum gas at 0.29 gwei, and
Base gas at 0.006 gwei. The Base figures include Base's fee for posting the
transaction to Ethereum.

| Action | Gas | Ethereum | Base (layer 2) |
|---|---:|---:|---:|
| Register a participant | 145,000 | $0.064 | $0.0013 |
| Register a batch | 468,000 | $0.207 | $0.0043 |
| Issue codes for every pack of a batch | 178,000 | $0.078 | $0.0016 |
| Dispatch a consignment | 312,000 | $0.138 | $0.0029 |
| Accept a consignment | 246,000 | $0.109 | $0.0022 |
| Dispense | 172,000 | $0.076 | $0.0016 |
| Dispense 5 scanned packs | 314,000 | $0.139 | $0.0029 |
| Write a prescription | 157,000 | $0.069 | $0.0014 |
| Fill a prescription | 941,000 | $0.416 | $0.0086 |
| Submit an anonymous report (proof checked on chain) | 291,000 | $0.129 | $0.0027 |
| Attach an encrypted document for 2 readers | 352,000 | $0.156 | $0.0032 |
| Log an hour of temperatures | 64,000 | $0.028 | $0.0006 |
| Log an excursion, which holds the batch | 179,000 | $0.079 | $0.0016 |
| Recall a batch | 93,000 | $0.041 | $0.0009 |
| Deploy all nine contracts | 19,591,000 | $8.66 | $0.18 |

- **Base is 47 to 48 times cheaper** for every action. A prescription fill
  costs under a cent there, which makes per-pack tracking affordable for a
  real pharmacy.
- **Ethereum's next upgrade makes storage much dearer, and Sepolia already
  shows it.** Sepolia has run Glamsterdam since October 2026, and EIP-8037
  in that upgrade raises a new storage slot from 20,000 to 98,000 gas. The
  demo's transactions there used:
  - 2.4 to 4.4 times the gas they used on Base for every call that records
    something new, such as a batch, a consignment or a participant;
  - 1.14 times for an hour of temperature logging, which writes little new
    storage;
  - 7 times to deploy the registry.

  Base's advantage will widen once mainnet follows.
- **Prescription fills are the most expensive action.** 16 Poseidon hashes
  insert the patient's leaf into the report tree, about 0.5M of the 0.94M gas.
- **A gasless call costs 39,380 gas more than a direct one**, 29% extra on a
  dispense, for the forwarder's signature and nonce checks. The relayer pays
  it, not the user.

**Speed.**

| What | Measured |
|---|---|
| Generate a report's zero-knowledge proof | 0.32 s median over 10 runs (0.30–0.67 s), Apple M5, snarkjs in Node |
| Block interval, Ethereum Sepolia | 13.5 s (last 1,000 blocks) |
| Block interval, Base Sepolia | 0.2 s (last 1,000 blocks) |
| Write confirmed on a Sepolia-like chain (Caliper, v1) | 6–9 s, 2,750 of 2,750 succeeded |
| Load the event index (30 KB per chain) | 0.3 s |
| Relayer `/health` | 0.2 s median over 5 calls |
| AI risk briefing (28 Dec 2026) | about 5 s each, 5 of 5 succeeded |
| App download | 940 KB of JavaScript and CSS before compression |

## Testing and quality

- **Tests:**
  - 296 contract tests, covering every revert path, plus integration tests
    for the full drug lifecycle and for gasless calls.
  - Line coverage is above 99%.
  - CI runs everything on every pull request.
- **[Developer page](https://gargigupta-io.github.io/medtrace/#/dev):** shows
  every test case with its result, coverage per contract and the deployed
  addresses, all built from the published commit.
- **Load test:** done with Hyperledger Caliper (`caliper/`) on v1, with 12 s
  blocks like Sepolia's. All 2,750 transactions succeeded. Writes confirmed
  in 6 to 9 s, inside one block, and reads took under 0.01 s.
- **Static analysis:** Slither found no high or medium issues in the v2
  contracts.

## Deployments (v5, 28 Dec 2026)

Ethereum Sepolia, from block 12429592:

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

Base Sepolia, from block 77677690:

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

Relayer and AI briefings:
`https://medtrace-relayer.medtrace-relayer.workers.dev` (`/health` shows its
balance on each chain).

<details>
<summary>Deploying your own copy</summary>

1. Copy `.env.example` to `.env` and fill it in. It needs a dedicated
   test-only deployer key, an RPC URL and an Etherscan key.
2. Run `npm run deploy:sepolia`, then `npm run verify:sepolia`, then
   `npm run seed:sepolia`. Use the `base-sepolia` versions of the same
   scripts for the layer 2.
3. The frontend reads the addresses from `deployments/<network>.json`.

**Relayer** (`relayer/`, Cloudflare free tier):

```bash
cd relayer && npm install && npx wrangler login
npx wrangler kv namespace create LIMITS     # put the id in wrangler.toml
npx wrangler secret put RELAYER_KEY         # a fresh wallet with a little test ETH
npm run deploy
```

Then set the repository variable `RELAYER_URL` to the Worker's URL, and the
next publish turns gasless on.

**QA certificates:** `npm run upload:cert -- file.pdf` pins a certificate to
IPFS through Pinata, using `PINATA_JWT` from `.env`. In the app, a
manufacturer pastes their own Pinata key instead, and it's kept only in
their browser.
</details>

## License

MIT. The generated Groth16 verifier is GPL-3.0, from snarkjs's template.
