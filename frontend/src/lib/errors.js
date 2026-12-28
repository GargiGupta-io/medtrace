import { allErrors } from "./contracts.js";
import { formatUnits } from "ethers";

// The contracts' custom errors, in words a pharmacist or manufacturer can act on.
const MESSAGES = {
  AccessControlUnauthorizedAccount: () => "Your account doesn't have the role this action needs.",
  ZeroQuantity: () => "Quantity must be more than zero.",
  EmptyField: () => "A required field is empty.",
  InvalidDates: () => "The manufacture date must be set and not in the future, and expiry must come after it and be in the future.",
  FieldTooLong: () => "A field is too long. Names and licence IDs allow 64 characters, composition 256.",
  InvalidCid: () => "That certificate link isn't an IPFS CID. It should start with Qm or b.",
  RoleManagedByRegistry: () => "Roles can't be granted directly. Use the participant tools, or invite a new admin.",
  LastAdmin: () => "You can't remove the last admin. Add another admin first.",
  BatchNotFound: (a) => `Batch #${a[0]} doesn't exist. It may be forged.`,
  AlreadyRegistered: () => "That address is already registered (or is already an admin).",
  NotRegistered: (a) => `${short(a[0])} isn't an active participant. If this is your consignment, ask the sender to cancel it.`,
  InvalidRole: () => "That isn't a valid participant role.",
  InvalidRoute: () => "That handoff isn't allowed. Stock only moves to a distributor or pharmacy.",
  InsufficientStock: (a) => `Not enough stock: you hold ${num(a.at(-2))}, tried to move ${num(a.at(-1))}.`,
  BatchIsExpired: (a) => `Batch #${a[0]} has expired. It can't be moved or dispensed.`,
  BatchIsRecalled: (a) => `Batch #${a[0]} has been recalled. It can't be moved or dispensed.`,
  TransferAlreadyPending: () => "There's already a transfer of this batch waiting for that recipient.",
  NoPendingTransfer: () => "There's no pending transfer to act on.",
  SelfTransfer: () => "You can't send stock to yourself.",
  ZeroAddress: () => "A recipient address is required.",
  NotPharmacy: () => "Only a pharmacy can dispense.",
  NotAuthorisedToRecall: () => "Only the batch's manufacturer (while still active) or a regulator can recall it.",
  AlreadyRecalled: (a) => `Batch #${a[0]} is already recalled.`,
  BatchIsQuarantined: (a) => `Batch #${a[0]} is on hold while a problem is investigated. It can't be moved or dispensed until it's released.`,
  AlreadyQuarantined: (a) => `Batch #${a[0]} is already on hold.`,
  NotQuarantined: (a) => `Batch #${a[0]} isn't on hold.`,
  NotAuthorisedToQuarantine: () => "Only the batch's manufacturer (while still active) or a regulator can place a hold. A hold placed by a regulator can only be lifted by a regulator.",
  StockNotDisposable: (a) => `Batch #${a[0]} is still good. Only recalled or expired stock can be destroyed.`,
  ReturnNotAllowed: (a) => `Batch #${a[0]} is still good, so it can't go back to the manufacturer. Returns are for recalled, on-hold or expired stock.`,
  Paused: () => "The network is paused for an emergency. Recalls, holds, returns and write-offs still work; everything else waits until an admin resumes it.",
  NotPaused: () => "The network isn't paused.",
  NotAuthorisedToPause: () => "Only an admin or a regulator can pause the network, and only an admin can resume it.",
  NoAdminProposal: () => "There's no admin invitation for that account.",
  TransferHasLapsed: () => "This consignment waited more than 30 days and has lapsed. It can only be sent back to the sender now.",
  TransferNotLapsed: () => "This consignment hasn't reached its 30-day limit yet. The recipient can still accept or reject it, or the sender can cancel it.",
  NotAuthorisedToForceReturn: () => "Only an admin or a regulator can recover stock from a revoked participant.",
  HolderStillActive: () => "That holder is still active, so their stock isn't stranded. They can ship it or send it back themselves.",
  NotBatchManufacturer: () => "Only the batch's own manufacturer, while still active, can do this.",
  SerialsAlreadySet: (a) => `Batch #${a[0]} already has its pack codes. They can only be set once.`,
  InvalidSerialSet: () => "The pack-code set is incomplete: it needs a root, a pack count no bigger than the batch, and the IPFS list.",
  DispensingStarted: (a) => `Batch #${a[0]} has already been partly dispensed, so it can't be serialised any more.`,
  SerialsRequired: (a) => `Batch #${a[0]} has a code on every pack. Scan the packs you're handing over instead of typing a quantity.`,
  SerialsInUse: (a) => `Some of batch #${a[0]}'s pack codes have already been used, so the codes can't be withdrawn.`,
  SerialsNotSet: (a) => `Batch #${a[0]} has no pack codes. Dispense it by quantity.`,
  LengthMismatch: () => "Each scanned pack needs its proof. Rescan and try again.",
  InvalidSerial: () => "That pack code isn't one of this batch's packs. The pack may be counterfeit, or from a different batch.",
  SerialAlreadyDispensed: (a) => `That pack code was already dispensed by ${short(a[2])} on ${new Date(Number(a[3]) * 1000).toLocaleDateString("en-IN")}. One of the two packs is a copy: set this one aside and report it.`,
  NotPrescriber: () => "Only a registered prescriber can issue prescriptions.",
  InvalidPrescription: () => "The prescription is incomplete: it needs a drug, a quantity, and an expiry within the next year.",
  PrescriptionNotFound: (a) => `There's no prescription #${a[0]}. Check the code on the patient's prescription.`,
  NotYourPrescription: () => "Only the prescriber who issued a prescription can cancel it.",
  PrescriptionIsCancelled: (a) => `Prescription #${a[0]} was cancelled by its prescriber. It can't be filled.`,
  PrescriptionExpired: (a) => `Prescription #${a[0]} expired on ${new Date(Number(a[1]) * 1000).toLocaleDateString("en-IN")}. The patient needs a new one.`,
  WrongClaim: (a) => `The code doesn't match prescription #${a[0]}. Scan the patient's own prescription QR code.`,
  WrongDrug: (a) => `Batch #${a[1]} isn't the drug on prescription #${a[0]}.`,
  OverPrescribed: (a) => `Prescription #${a[0]} has only ${num(a[1])} units left; you tried to give ${num(a[2])}.`,
  PrescriptionRequired: (a) => `Batch #${a[0]} is prescription-only. Fill it against the patient's prescription.`,
  AlreadyPrescriptionOnly: (a) => `Batch #${a[0]} is already prescription-only.`,
  PrescriptionsNotSet: () => "Prescriptions aren't set up on this deployment.",
  InvalidReportLeaf: () => "The prescription code didn't produce a valid report entry. Scan it again.",
  ReportTreeFull: () => "The ledger's report list is full, so prescriptions can't be filled on this deployment any more.",
  InvalidReportKind: () => "That isn't a kind of report the ledger accepts.",
  UnknownReportRoot: () => "This report refers to a list of fills the ledger has never had. It isn't genuine.",
  ReportAlreadyFiled: () => "This report is already on the ledger. Each prescription can send each kind of report about a batch once.",
  InvalidReportProof: () => "The report's proof doesn't check out. It may have been altered.",
  NotActiveParticipant: (a) => `${short(a[0])} isn't an active participant, so it can't hold private documents.`,
  InvalidPublicKey: () => "That document key isn't valid. Set it up again.",
  EmptyCid: () => "The document didn't upload. Try again.",
  KindTooLong: () => "The document type is too long. Keep it to 32 characters.",
  EmptyContentHash: () => "The document is missing its fingerprint. Try again.",
  NoReaders: () => "Choose at least one person who can read it.",
  TooManyReaders: () => "A document can be shared with up to 20 participants at a time.",
  NoEncryptionKey: (a) => `${short(a[0])} hasn't set up a document key yet, so nothing can be encrypted for them.`,
  InvalidWrappedKey: () => "A reader's key didn't encrypt properly. Try again.",
  AlreadyShared: (a) => `${short(a[1])} can already read this document.`,
  DocumentNotFound: (a) => `Document #${a[0]} doesn't exist.`,
  RangeAlreadySet: () => "This batch's storage range is already set. It can't be changed.",
  InvalidRange: () => "The lowest temperature must be below the highest.",
  SensorAlreadyRegistered: () => "That data logger is already registered.",
  LabelTooLong: () => "The logger's label is too long. Keep it to 32 characters.",
  UnknownSensor: () => "That reading isn't signed by an active, registered data logger.",
  NotSensorOwner: () => "Only the logger's owner can retire it.",
  RangeNotSet: (a) => `Batch #${a[0]} has no storage range, so it isn't monitored.`,
  InvalidWindow: () => "That logging window doesn't make sense: check its times and readings.",
  WindowOverlaps: () => "This logger already sent a window covering that time.",
  NoStake: (a) => `${short(a[0])} doesn't hold batch #${a[1]} or have a consignment of it on the way, so its loggers can't report on it.`,
  NotUploader: () => "Only the participant who attached a document can share it.",
  InvalidStatusTransition: () => "That status change isn't allowed. A recall is final and can't be undone.",
};

const short = (addr) => `${addr.slice(0, 6)}…${addr.slice(-4)}`;
const num = (v) => Number(formatUnits(v, 0)).toLocaleString("en-IN");

function findRevertData(err) {
  for (const candidate of [err?.data, err?.info?.error?.data, err?.error?.data, err?.info?.error?.data?.data]) {
    if (typeof candidate === "string" && candidate.startsWith("0x") && candidate.length >= 10) return candidate;
  }
  return null;
}

// Failures that come from the wallet or the network rather than a contract rule.
const WALLET_AND_NETWORK = {
  INSUFFICIENT_FUNDS: () => "This wallet doesn't have enough ETH to pay the network fee. On Sepolia, get free test ETH from a faucet.",
  NONCE_EXPIRED: () => "Your wallet tried to reuse an old transaction slot. Reset the account's activity in MetaMask (Settings → Advanced → Clear activity) and try again.",
  REPLACEMENT_UNDERPRICED: () => "A transaction is already pending from this wallet. Wait for it, or speed it up in MetaMask.",
  NETWORK_ERROR: () => "Lost contact with the network. Check your connection. If the transaction was sent, it may still confirm: the dashboard updates when it does.",
  TIMEOUT: () => "The network didn't answer in time. If the transaction was sent, it may still confirm: the dashboard updates when it does.",
  TRANSACTION_REPLACED: (err) =>
    err.cancelled
      ? "You cancelled this in your wallet (or sent something else in its place), so it never happened."
      : "You sped this up in your wallet, but the faster copy was rejected by the contract.",
};

export function explainError(err) {
  if (err?.code === "ACTION_REJECTED" || err?.info?.error?.code === 4001) return "You cancelled it in your wallet.";
  if (err?.code === "TRANSACTION_REPLACED") return WALLET_AND_NETWORK.TRANSACTION_REPLACED(err);
  const data = findRevertData(err);
  if (data) {
    try {
      const parsed = allErrors.parseError(data);
      if (parsed) return (MESSAGES[parsed.name] ?? (() => `Rejected by the contract: ${parsed.name}.`))(parsed.args);
    } catch {
      /* not one of ours */
    }
  }
  if (err?.revert?.name) return (MESSAGES[err.revert.name] ?? (() => `Rejected: ${err.revert.name}.`))(err.revert.args);
  if (WALLET_AND_NETWORK[err?.code]) return WALLET_AND_NETWORK[err.code](err);
  if (/insufficient funds/i.test(err?.info?.error?.message ?? err?.message ?? "")) return WALLET_AND_NETWORK.INSUFFICIENT_FUNDS();
  return err?.shortMessage || err?.message || "Something went wrong.";
}
