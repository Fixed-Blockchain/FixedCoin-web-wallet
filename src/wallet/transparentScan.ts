import type {
  ElectrumBalance,
  ElectrumHistoryEntry,
  ElectrumUtxo,
} from '../network/electrum';
import { ElectrumSessionUnhealthyError } from '../network/electrum';
import type { DerivedAddress as WorkerDerivedAddress, SingleKeyAddress } from '../crypto/workerProtocol';
import {
  DEFAULT_HD_GAP_LIMIT,
  deriveHdPath,
  HD_ACCOUNT_TEMPLATES,
  LEGACY_ACCOUNT_ONE_MAX_ALLOCATED_INDEX,
  LEGACY_ACCOUNT_ONE_TEMPLATES,
  type HdAccountTemplate,
  type HdBranch,
  type HdScanRequirement,
  type TransparentScriptType,
  type WalletSourceKind,
} from '../domain/wallet-policy';
import { createConcurrencyLimiter, mapWithConcurrency } from '../services/concurrency';
import {
  mergeWalletHistoryPublication,
  normalizeWalletHistory,
} from '../services/walletHistory';
import {
  annotateCoinbaseMaturity,
  getImmatureCoinbaseSummary,
  isTransparentUtxoSpendable,
} from './coinbaseMaturity';

const ELECTRUM_READ_MAX_ATTEMPTS = 3;
const ELECTRUM_READ_RETRY_DELAY_MS = 100;
// A confirmed tip can arrive before ElectrumX has reconciled its mempool.
const BALANCE_RETRY_DELAYS_MS = [250, 1_000, 5_000] as const;
const SCAN_NETWORK_CONCURRENCY = 6;
const SCAN_COLLECTION_CONCURRENCY = 6;
const MAX_GAP_LIMIT = 100;

export type HdSourceKind = Extract<WalletSourceKind, 'bip39-hd' | 'email-credentials'>;

export type HdScanTemplate = HdAccountTemplate & {
  account: 0 | 1;
  sequenceKey: string;
};

export const HD_SCAN_TEMPLATES: readonly HdScanTemplate[] = [
  ...HD_ACCOUNT_TEMPLATES.map((template) => ({
    ...template,
    account: 0 as const,
    sequenceKey: `account-0:${template.key}`,
  })),
  ...LEGACY_ACCOUNT_ONE_TEMPLATES.map((template) => ({
    ...template,
    account: 1 as const,
    sequenceKey: `account-1:${template.key}`,
  })),
];

type PublicAddressMaterial = Pick<
  WorkerDerivedAddress,
  | 'address'
  | 'publicKeyHex'
  | 'scriptHex'
  | 'redeemScriptHex'
  | 'tapInternalKeyHex'
  | 'scriptType'
>;

export type HdWalletAddress = PublicAddressMaterial & {
  ownerKind: 'hd';
  account: 0 | 1;
  accountKey: HdAccountTemplate['key'];
  accountLabel: string;
  accountPath: string;
  recoveryOnly: boolean;
  branch: HdBranch;
  index: number;
  path: string;
};

export type SingleKeyWalletAddress = PublicAddressMaterial & {
  ownerKind: 'single-key';
  keyAddressIndex: number;
  publicKeyCompressed: boolean;
};

export type WalletAddress = HdWalletAddress | SingleKeyWalletAddress;

export type ScannedAddress = WalletAddress & {
  balance: ElectrumBalance;
  utxos: ElectrumUtxo[];
  history: ElectrumHistoryEntry[];
  used: boolean;
};

export type HdGapCoverage = {
  mode: 'gap';
  sequenceKey: string;
  account: 0 | 1;
  accountKey: HdAccountTemplate['key'];
  branch: HdBranch;
  highestScannedIndex: number;
  lastUsedIndex: number;
  trailingUnused: number;
  gapLimit: number;
  complete: true;
};

export type ExplicitRangeCoverage = {
  mode: 'explicit-range';
  sequenceKey: string;
  account: 0 | 1;
  accountKey: HdAccountTemplate['key'];
  branch: HdBranch;
  fromIndex: number;
  toIndex: number;
  complete: true;
};

export type SingleKeyCoverage = {
  mode: 'single-key';
  addressCount: number;
  complete: true;
};

export type ScanCoverage = HdGapCoverage | ExplicitRangeCoverage | SingleKeyCoverage;

export type TransparentWalletSnapshot = {
  schemaVersion: 1;
  sourceKind: WalletSourceKind;
  scanMode: 'gap' | 'gap-with-recovery' | 'explicit-range' | 'single-key';
  confirmedSats: number;
  unconfirmedSats: number;
  balanceSats: number;
  spendableSats: number;
  immatureCoinbaseSats: number;
  immatureCoinbaseBlocksRemaining: number;
  utxos: ElectrumUtxo[];
  history: ElectrumHistoryEntry[];
  addresses: ScannedAddress[];
  usedAddresses: ScannedAddress[];
  spendableAddresses: ScannedAddress[];
  gapLimit: number | null;
  coverage: ScanCoverage[];
  scannedAt: string;
};

export const addressStatusNeedsHdDiscovery = (
  snapshot: TransparentWalletSnapshot,
  known: ScannedAddress,
): boolean => {
  if (known.ownerKind !== 'hd') return false;
  // A sparse manual recovery does not advance the automatic discovery window.
  // A projected change output can already be marked used before gap discovery.
  return snapshot.coverage.some(
    (range) =>
      range.mode === 'gap' &&
      range.account === known.account &&
      range.accountKey === known.accountKey &&
      range.branch === known.branch &&
      (!known.used || known.index > range.lastUsedIndex) &&
      known.index <= range.highestScannedIndex,
  );
};

export type ElectrumReader = {
  readonly groupedSubscriptions?: boolean;
  getAddressBalance(address: string): Promise<ElectrumBalance>;
  getAddressUtxos(address: string): Promise<ElectrumUtxo[]>;
  getAddressHistory(address: string): Promise<ElectrumHistoryEntry[]>;
  getTransactionHex?(txid: string): Promise<string>;
};

export type HdAddressDeriver = (
  sessionId: string,
  requests: Array<{ path: string; scriptType: TransparentScriptType }>,
) => Promise<WorkerDerivedAddress[]>;

export type TransparentScanProgress = Readonly<{
  completedAddresses: number;
  scheduledAddresses: number;
  sequenceKey?: string;
  branch?: HdBranch;
}>;

export type TransparentScanProgressListener = (progress: TransparentScanProgress) => void;

type ElectrumScanOperation = 'balance' | 'history' | 'utxos';
type NetworkTaskRunner = <T>(task: () => Promise<T>) => Promise<T>;
type ConfirmAddressEmpty = (address: string) => Promise<boolean>;
type ScanControl = {
  failure: unknown;
  signal?: AbortSignal;
  confirmAddressEmpty?: ConfirmAddressEmpty;
  transactionReads: Map<string, Promise<string>>;
  fail(caught: unknown): void;
  check(): void;
};

type ScanProgressTracker = {
  reserve(count: number, sequenceKey?: string, branch?: HdBranch): void;
  complete(sequenceKey?: string, branch?: HdBranch): void;
  finish(total: number): void;
};

export class TransparentScanAbortedError extends Error {
  constructor() {
    super('Transparent wallet scan aborted.');
    this.name = 'TransparentScanAbortedError';
  }
}

export class TransparentScanIncompleteError extends Error {
  readonly address: string;
  readonly operation: ElectrumScanOperation;
  readonly attempts: number;
  readonly originalError: Error;

  constructor({
    address,
    operation,
    attempts,
    cause,
  }: {
    address: string;
    operation: ElectrumScanOperation;
    attempts: number;
    cause: unknown;
  }) {
    super(`Transparent wallet scan incomplete: failed to read ${operation} for ${address}.`);
    this.name = 'TransparentScanIncompleteError';
    this.address = address;
    this.operation = operation;
    this.attempts = attempts;
    this.originalError = cause instanceof Error ? cause : new Error(String(cause));
  }
}

export class TransparentScanRangeExhaustedError extends Error {
  constructor(sequenceKey: string, branch: HdBranch) {
    super(
      `Transparent wallet scan cannot prove gap completion for ${sequenceKey}/${branch} before index ${LEGACY_ACCOUNT_ONE_MAX_ALLOCATED_INDEX}.`,
    );
    this.name = 'TransparentScanRangeExhaustedError';
  }
}

export class TransparentSnapshotIntegrityError extends Error {
  constructor(detail: string) {
    super(`Transparent wallet snapshot rejected: ${detail}.`);
    this.name = 'TransparentSnapshotIntegrityError';
  }
}

export class TransparentBalanceMismatchError extends TransparentSnapshotIntegrityError {
  constructor(address: string) {
    super(`balance/listunspent mismatch for ${address}`);
    this.name = 'TransparentBalanceMismatchError';
  }
}

const createScanControl = (
  signal?: AbortSignal,
  confirmAddressEmpty?: ConfirmAddressEmpty,
): ScanControl => ({
  failure: undefined,
  signal,
  confirmAddressEmpty,
  transactionReads: new Map(),
  fail(caught) {
    if (this.failure === undefined) this.failure = caught;
  },
  check() {
    if (this.signal?.aborted) throw new TransparentScanAbortedError();
    if (this.failure !== undefined) throw this.failure;
  },
});

const createScanProgressTracker = (
  onProgress?: TransparentScanProgressListener,
): ScanProgressTracker | undefined => {
  if (!onProgress) return undefined;
  let completedAddresses = 0;
  let scheduledAddresses = 0;

  const emit = (sequenceKey?: string, branch?: HdBranch) =>
    onProgress({
      completedAddresses,
      scheduledAddresses,
      ...(sequenceKey ? { sequenceKey } : {}),
      ...(branch ? { branch } : {}),
    });

  return {
    reserve(count, sequenceKey, branch) {
      scheduledAddresses += count;
      emit(sequenceKey, branch);
    },
    complete(sequenceKey, branch) {
      completedAddresses += 1;
      emit(sequenceKey, branch);
    },
    finish(total) {
      completedAddresses = total;
      scheduledAddresses = total;
      emit();
    },
  };
};

const settleAll = async <T>(tasks: readonly Promise<T>[]): Promise<T[]> => {
  const settled = await Promise.allSettled(tasks);
  const failure = settled.find(
    (result): result is PromiseRejectedResult => result.status === 'rejected',
  );
  if (failure) throw failure.reason;
  return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
};

const waitForScanRetry = (delayMs: number, control: ScanControl) =>
  new Promise<void>((resolve, reject) => {
    const signal = control.signal;
    const finish = () => {
      if (signal) signal.removeEventListener('abort', abort);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    const abort = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
      reject(new TransparentScanAbortedError());
    };
    if (!signal) return;
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });

const readElectrumWithRetry = async <T>({
  address,
  operation,
  read,
  control,
}: {
  address: string;
  operation: ElectrumScanOperation;
  read: () => Promise<T>;
  control: ScanControl;
}) => {
  let lastError: unknown;

  for (let attempt = 1; attempt <= ELECTRUM_READ_MAX_ATTEMPTS; attempt += 1) {
    control.check();
    try {
      return await read();
    } catch (caught) {
      if (
        caught instanceof ElectrumSessionUnhealthyError ||
        caught instanceof TransparentScanAbortedError
      ) {
        throw caught;
      }
      lastError = caught;
      if (attempt < ELECTRUM_READ_MAX_ATTEMPTS) {
        await waitForScanRetry(ELECTRUM_READ_RETRY_DELAY_MS * attempt, control);
      }
    }
  }

  throw new TransparentScanIncompleteError({
    address,
    operation,
    attempts: ELECTRUM_READ_MAX_ATTEMPTS,
    cause: lastError,
  });
};

const validateGapLimit = (gapLimit: number) => {
  if (!Number.isSafeInteger(gapLimit) || gapLimit < 1 || gapLimit > MAX_GAP_LIMIT) {
    throw new Error(`Gap limit must be an integer between 1 and ${MAX_GAP_LIMIT}.`);
  }
};

const issuedRequirementKey = ({
  account,
  accountKey,
  branch,
}: Pick<HdScanRequirement, 'account' | 'accountKey' | 'branch'>) =>
  `${account}:${accountKey}:${branch}`;

const normalizeIssuedRequirements = (
  requirements: readonly HdScanRequirement[],
) => {
  const normalized = new Map<string, number>();
  for (const requirement of requirements) {
    const template = HD_SCAN_TEMPLATES.find(
      (candidate) =>
        candidate.account === requirement.account &&
        candidate.key === requirement.accountKey,
    );
    if (
      !template ||
      (requirement.branch !== 'external' && requirement.branch !== 'internal') ||
      !Number.isSafeInteger(requirement.highestIssuedIndex) ||
      requirement.highestIssuedIndex < 0 ||
      requirement.highestIssuedIndex > LEGACY_ACCOUNT_ONE_MAX_ALLOCATED_INDEX
    ) {
      throw new Error('Invalid issued HD address requirement.');
    }
    const key = issuedRequirementKey(requirement);
    if (normalized.has(key)) {
      throw new Error(`Duplicate issued HD address requirement for ${key}.`);
    }
    normalized.set(key, requirement.highestIssuedIndex);
  }
  return normalized;
};

const validateIndex = (index: number, label: string) => {
  if (
    !Number.isSafeInteger(index) ||
    index < 0 ||
    index > LEGACY_ACCOUNT_ONE_MAX_ALLOCATED_INDEX
  ) {
    throw new Error(
      `${label} must be between 0 and ${LEGACY_ACCOUNT_ONE_MAX_ALLOCATED_INDEX}.`,
    );
  }
};

const validatePublicAddressMaterial = (
  address: PublicAddressMaterial,
  expectedScriptType: TransparentScriptType,
) => {
  if (address.scriptType !== expectedScriptType) {
    throw new TransparentSnapshotIntegrityError('derived script type does not match request');
  }
  if (address.address.trim() === '') {
    throw new TransparentSnapshotIntegrityError('derived address is empty');
  }
  for (const [label, value] of [
    ['public key', address.publicKeyHex],
    ['script', address.scriptHex],
  ] as const) {
    if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(value)) {
      throw new TransparentSnapshotIntegrityError(`derived ${label} is not valid hex`);
    }
  }
};

const deriveAddressBatch = async (
  sessionId: string,
  template: HdScanTemplate,
  branch: HdBranch,
  indices: number[],
  deriveAddresses: HdAddressDeriver,
  control: ScanControl,
): Promise<HdWalletAddress[]> => {
  control.check();
  const requests = indices.map((index) => ({
    path: deriveHdPath(template, branch, index),
    scriptType: template.scriptType,
  }));
  const derived = await deriveAddresses(sessionId, requests);
  control.check();
  if (derived.length !== requests.length) {
    throw new TransparentSnapshotIntegrityError('address derivation returned a partial batch');
  }

  return derived.map((address, offset) => {
    const request = requests[offset];
    const index = indices[offset];
    if (!request || index === undefined || address.path !== request.path) {
      throw new TransparentSnapshotIntegrityError('address derivation returned an unexpected path');
    }
    validatePublicAddressMaterial(address, request.scriptType);
    return {
      ownerKind: 'hd',
      account: template.account,
      accountKey: template.key,
      accountLabel: template.label,
      accountPath: template.accountPath,
      recoveryOnly: template.recoveryOnly,
      branch,
      index,
      path: address.path,
      scriptType: address.scriptType,
      address: address.address,
      publicKeyHex: address.publicKeyHex,
      scriptHex: address.scriptHex,
      ...(address.redeemScriptHex ? { redeemScriptHex: address.redeemScriptHex } : {}),
      ...(address.tapInternalKeyHex
        ? { tapInternalKeyHex: address.tapInternalKeyHex }
        : {}),
    };
  });
};

const addressIdentity = (address: WalletAddress) =>
  address.ownerKind === 'hd' ? address.path : `single-key:${address.keyAddressIndex}`;

const compareAddresses = (left: ScannedAddress, right: ScannedAddress) => {
  if (left.ownerKind !== right.ownerKind) return left.ownerKind.localeCompare(right.ownerKind);
  if (left.ownerKind === 'single-key' && right.ownerKind === 'single-key') {
    return left.keyAddressIndex - right.keyAddressIndex;
  }
  if (left.ownerKind === 'hd' && right.ownerKind === 'hd') {
    if (left.account !== right.account) return left.account - right.account;
    const leftFamily = HD_SCAN_TEMPLATES.findIndex(
      (template) =>
        template.account === left.account && template.key === left.accountKey,
    );
    const rightFamily = HD_SCAN_TEMPLATES.findIndex(
      (template) =>
        template.account === right.account && template.key === right.accountKey,
    );
    if (leftFamily !== rightFamily) return leftFamily - rightFamily;
    if (left.branch !== right.branch) return left.branch === 'external' ? -1 : 1;
    return left.index - right.index;
  }
  return 0;
};

const safeAdd = (total: number, value: number, label: string) => {
  const next = total + value;
  if (!Number.isSafeInteger(next)) {
    throw new TransparentSnapshotIntegrityError(`${label} exceeds the safe integer range`);
  }
  return next;
};

const buildSnapshot = ({
  sourceKind,
  scanMode,
  addresses,
  gapLimit,
  coverage,
}: {
  sourceKind: WalletSourceKind;
  scanMode: TransparentWalletSnapshot['scanMode'];
  addresses: readonly ScannedAddress[];
  gapLimit: number | null;
  coverage: ScanCoverage[];
}): TransparentWalletSnapshot => {
  const identities = new Set<string>();
  for (const address of addresses) {
    const identity = addressIdentity(address);
    if (identities.has(identity)) {
      throw new TransparentSnapshotIntegrityError(`duplicate address owner ${identity}`);
    }
    identities.add(identity);
  }

  const sortedAddresses = [...addresses].sort(compareAddresses);
  const usedAddresses = sortedAddresses.filter((address) => address.used);
  const utxoMap = new Map<string, ElectrumUtxo>();
  const historyMap = new Map<string, ElectrumHistoryEntry>();

  for (const address of usedAddresses) {
    for (const utxo of address.utxos) {
      const outpoint = `${utxo.txid}:${utxo.vout}`;
      const existing = utxoMap.get(outpoint);
      if (
        existing &&
        (existing.address !== utxo.address ||
          existing.valueSats !== utxo.valueSats ||
          existing.height !== utxo.height)
      ) {
        throw new TransparentSnapshotIntegrityError(
          `Electrum returned conflicting data for ${outpoint}`,
        );
      }
      utxoMap.set(outpoint, utxo);
    }

    for (const entry of address.history) {
      const existing = historyMap.get(entry.txid);
      if (
        !existing ||
        entry.height > existing.height ||
        (entry.height === existing.height && entry.address < existing.address)
      ) {
        historyMap.set(entry.txid, entry);
      }
    }
  }

  const confirmedSats = sortedAddresses.reduce(
    (total, address) => safeAdd(total, address.balance.confirmedSats, 'confirmed balance'),
    0,
  );
  const unconfirmedSats = sortedAddresses.reduce(
    (total, address) =>
      safeAdd(total, address.balance.unconfirmedSats, 'unconfirmed balance'),
    0,
  );
  const balanceSats = safeAdd(confirmedSats, unconfirmedSats, 'aggregate balance');
  if (balanceSats < 0) {
    throw new TransparentSnapshotIntegrityError('aggregate balance is negative');
  }
  const utxos = [...utxoMap.values()];
  const spendableSats = utxos
    .filter(isTransparentUtxoSpendable)
    .reduce(
      (total, utxo) => safeAdd(total, utxo.valueSats, 'spendable balance'),
      0,
    );
  const spendableAddresses = usedAddresses.filter((address) =>
    address.utxos.some(isTransparentUtxoSpendable),
  );
  const immatureCoinbase = getImmatureCoinbaseSummary(utxos);

  return {
    schemaVersion: 1,
    sourceKind,
    scanMode,
    confirmedSats,
    unconfirmedSats,
    balanceSats,
    spendableSats,
    immatureCoinbaseSats: immatureCoinbase.amountSats,
    immatureCoinbaseBlocksRemaining: immatureCoinbase.blocksRemaining,
    utxos,
    history: normalizeWalletHistory([...historyMap.values()]),
    addresses: sortedAddresses,
    usedAddresses,
    spendableAddresses,
    gapLimit,
    coverage,
    scannedAt: new Date().toISOString(),
  };
};

export const rebuildTransparentWalletSnapshot = (
  snapshot: TransparentWalletSnapshot,
  addresses: readonly ScannedAddress[],
): TransparentWalletSnapshot =>
  buildSnapshot({
    sourceKind: snapshot.sourceKind,
    scanMode: snapshot.scanMode,
    addresses,
    gapLimit: snapshot.gapLimit,
    coverage: snapshot.coverage,
  });

const validateBalanceForAddress = (balance: ElectrumBalance) => {
  if (
    !Number.isSafeInteger(balance.confirmedSats) ||
    balance.confirmedSats < 0 ||
    !Number.isSafeInteger(balance.unconfirmedSats) ||
    !Number.isSafeInteger(balance.totalSats) ||
    balance.totalSats < 0 ||
    balance.confirmedSats + balance.unconfirmedSats !== balance.totalSats
  ) {
    throw new TransparentSnapshotIntegrityError('Electrum returned an invalid balance');
  }
};

const validateAddressHistory = (
  address: string,
  history: ElectrumHistoryEntry[],
) => {
  for (const entry of history) {
    if (
      !/^[0-9a-f]{64}$/iu.test(entry.txid) ||
      !Number.isSafeInteger(entry.height) ||
      entry.height < -1 ||
      entry.address !== address
    ) {
      throw new TransparentSnapshotIntegrityError(
        `Electrum returned invalid history for ${address}`,
      );
    }
  }
};

const validateAddressUtxos = (address: string, utxos: ElectrumUtxo[]) => {
  for (const utxo of utxos) {
    if (
      !/^[0-9a-f]{64}$/iu.test(utxo.txid) ||
      !Number.isSafeInteger(utxo.vout) ||
      utxo.vout < 0 ||
      !Number.isSafeInteger(utxo.valueSats) ||
      utxo.valueSats < 0 ||
      !Number.isSafeInteger(utxo.height) ||
      utxo.height < 0 ||
      !Number.isSafeInteger(utxo.confirmations) ||
      utxo.confirmations < 0 ||
      utxo.address !== address
    ) {
      throw new TransparentSnapshotIntegrityError(
        `Electrum returned invalid UTXO data for ${address}`,
      );
    }
  }
};

const readScanTransaction = async (
  txid: string,
  electrum: ElectrumReader,
  runNetworkTask: NetworkTaskRunner,
  control: ScanControl,
) => {
  control.check();
  if (!electrum.getTransactionHex) {
    throw new Error('Transaction lookup unavailable for coinbase classification.');
  }
  const key = txid.toLowerCase();
  let read = control.transactionReads.get(key);
  if (!read) {
    read = runNetworkTask(() => electrum.getTransactionHex!(key)).catch((error: unknown) => {
      control.transactionReads.delete(key);
      throw error;
    });
    control.transactionReads.set(key, read);
  }
  const transaction = await read;
  control.check();
  return transaction;
};

const hydrateLegacyUtxos = async (
  utxos: ElectrumUtxo[],
  electrum: ElectrumReader,
  runNetworkTask: NetworkTaskRunner,
  control: ScanControl,
) => {
  if (!electrum.getTransactionHex || utxos.length === 0) return utxos;

  return mapWithConcurrency(
    utxos,
    SCAN_COLLECTION_CONCURRENCY,
    async (utxo) => {
      const rawTx = await readScanTransaction(utxo.txid, electrum, runNetworkTask, control);
      return { ...utxo, rawTx };
    },
  );
};

const emptyAddress = (derived: WalletAddress): ScannedAddress => ({
  ...derived,
  balance: { confirmedSats: 0, unconfirmedSats: 0, totalSats: 0 },
  utxos: [],
  history: [],
  used: false,
});

const scanAddressUnchecked = async (
  derived: WalletAddress,
  electrum: ElectrumReader,
  includeHistory: boolean,
  runNetworkTask: NetworkTaskRunner,
  control: ScanControl,
  previousAddress?: ScannedAddress,
): Promise<ScannedAddress> => {
  const [history, serverBalance] = await Promise.all([
    readElectrumWithRetry({
      address: derived.address,
      operation: 'history',
      read: () => runNetworkTask(() => electrum.getAddressHistory(derived.address)),
      control,
    }),
    readElectrumWithRetry({
      address: derived.address,
      operation: 'balance',
      read: () => runNetworkTask(() => electrum.getAddressBalance(derived.address)),
      control,
    }),
  ] as const);
  validateAddressHistory(derived.address, history);
  validateBalanceForAddress(serverBalance);
  const used = history.length > 0 || serverBalance.totalSats !== 0;
  if (!used) return emptyAddress(derived);

  const baseUtxos = await readElectrumWithRetry({
    address: derived.address,
    operation: 'utxos',
    read: () => runNetworkTask(() => electrum.getAddressUtxos(derived.address)),
    control,
  });
  validateAddressUtxos(derived.address, baseUtxos);
  const hydratedUtxos =
    derived.scriptType === 'p2pkh'
      ? await hydrateLegacyUtxos(baseUtxos, electrum, runNetworkTask, control)
      : baseUtxos;
  const utxos = await annotateCoinbaseMaturity(
    hydratedUtxos,
    previousAddress?.utxos ?? [],
    async (txid) => {
      const cached = hydratedUtxos.find((utxo) => utxo.txid === txid)?.rawTx;
      if (cached) return cached;
      return readScanTransaction(txid, electrum, runNetworkTask, control);
    },
  );
  const confirmedSats = utxos
    .filter((utxo) => utxo.confirmations > 0)
    .reduce(
      (total, utxo) => safeAdd(total, utxo.valueSats, 'address confirmed balance'),
      0,
    );
  const unconfirmedSats = utxos
    .filter((utxo) => utxo.confirmations <= 0)
    .reduce(
      (total, utxo) => safeAdd(total, utxo.valueSats, 'address unconfirmed balance'),
      0,
    );
  const totalSats = safeAdd(confirmedSats, unconfirmedSats, 'address balance');
  if (serverBalance.totalSats !== totalSats) {
    throw new TransparentBalanceMismatchError(derived.address);
  }
  const balance: ElectrumBalance = { confirmedSats, unconfirmedSats, totalSats };
  const spendableUtxoTxids = new Set(
    utxos.filter(isTransparentUtxoSpendable).map((utxo) => utxo.txid),
  );
  const currentHistory = includeHistory
    ? history
    : history.filter((entry) => spendableUtxoTxids.has(entry.txid));
  const retainedHistory = mergeWalletHistoryPublication(
    previousAddress?.history ?? [],
    currentHistory,
    'authoritative',
  );
  return { ...derived, balance, utxos, history: retainedHistory, used };
};

const scanAddress = async (
  derived: WalletAddress,
  electrum: ElectrumReader,
  includeHistory: boolean,
  runNetworkTask: NetworkTaskRunner,
  control: ScanControl,
  progress?: ScanProgressTracker,
  previousAddress?: ScannedAddress,
  sequenceKey?: string,
  branch?: HdBranch,
): Promise<ScannedAddress> => {
  try {
    control.check();
    const confirmAddressEmpty = control.confirmAddressEmpty;
    if (confirmAddressEmpty) {
      // The grouped transport limits whole requests. A per-address limiter here
      // would split a single discovery window into several partial groups.
      const empty = await (electrum.groupedSubscriptions
        ? confirmAddressEmpty(derived.address)
        : runNetworkTask(() => confirmAddressEmpty(derived.address)));
      control.check();
      if (typeof empty !== 'boolean') {
        throw new TransparentSnapshotIntegrityError('missing or invalid subscription result');
      }
      if (empty && !previousAddress?.used) {
        progress?.complete(sequenceKey, branch);
        return emptyAddress(derived);
      }
    }

    for (let attempt = 0; ; attempt += 1) {
      control.check();
      try {
        const scanned = await scanAddressUnchecked(
          derived, electrum, includeHistory, runNetworkTask, control, previousAddress,
        );
        progress?.complete(sequenceKey, branch);
        return scanned;
      } catch (caught) {
        const delay = BALANCE_RETRY_DELAYS_MS[attempt];
        if (!(caught instanceof TransparentBalanceMismatchError) || delay === undefined) {
          throw caught;
        }
        await waitForScanRetry(delay, control);
      }
    }
  } catch (caught) {
    control.fail(caught);
    throw caught;
  }
};

const trailingUnusedCount = (addresses: readonly ScannedAddress[]) => {
  let count = 0;
  for (let index = addresses.length - 1; index >= 0; index -= 1) {
    const address = addresses[index];
    if (!address || address.used) break;
    count += 1;
  }
  return count;
};

const createGapCoverage = (
  template: HdScanTemplate,
  branch: HdBranch,
  addresses: readonly ScannedAddress[],
  gapLimit: number,
): HdGapCoverage => {
  const hdAddresses = addresses.filter(
    (address): address is ScannedAddress & HdWalletAddress => address.ownerKind === 'hd',
  );
  const highestScannedIndex = hdAddresses.at(-1)?.index ?? -1;
  const lastUsedIndex = hdAddresses.reduce(
    (last, address) => (address.used ? address.index : last),
    -1,
  );
  const trailingUnused = trailingUnusedCount(hdAddresses);
  if (trailingUnused < gapLimit) {
    throw new TransparentSnapshotIntegrityError(
      `gap coverage for ${template.sequenceKey}/${branch} is incomplete`,
    );
  }
  return {
    mode: 'gap',
    sequenceKey: template.sequenceKey,
    account: template.account,
    accountKey: template.key,
    branch,
    highestScannedIndex,
    lastUsedIndex,
    trailingUnused,
    gapLimit,
    complete: true,
  };
};

type BranchScanResult = {
  addresses: ScannedAddress[];
  coverage: HdGapCoverage;
};

const scanHdBranch = async (
  sessionId: string,
  template: HdScanTemplate,
  branch: HdBranch,
  electrum: ElectrumReader,
  gapLimit: number,
  includeHistory: boolean,
  deriveAddresses: HdAddressDeriver,
  runNetworkTask: NetworkTaskRunner,
  control: ScanControl,
  highestIssuedIndex: number,
  progress?: ScanProgressTracker,
  previousSnapshot?: TransparentWalletSnapshot,
  refreshAddresses?: ReadonlySet<string>,
  reuseUnchanged = false,
): Promise<BranchScanResult> => {
  const allPreviousBranch =
    previousSnapshot?.addresses
      .filter(
        (address): address is ScannedAddress & HdWalletAddress =>
          address.ownerKind === 'hd' &&
          address.account === template.account &&
          address.accountKey === template.key &&
          address.branch === branch,
      )
      .sort((left, right) => left.index - right.index) ?? [];

  const previousByIndex = new Map<number, ScannedAddress & HdWalletAddress>();
  for (const address of allPreviousBranch) {
    if (
      previousByIndex.has(address.index) ||
      address.path !== deriveHdPath(template, branch, address.index) ||
      address.scriptType !== template.scriptType
    ) {
      throw new TransparentSnapshotIntegrityError(
        `previous coverage for ${template.sequenceKey}/${branch} is invalid`,
      );
    }
    previousByIndex.set(address.index, address);
  }
  let nextIndex = 0;
  while (previousByIndex.has(nextIndex)) nextIndex += 1;
  if (reuseUnchanged) {
    // Keep an unrelated manual recovery from extending this branch on a
    // notification for another account, even if its range adjoins the gap.
    const coverage = previousSnapshot?.coverage.find(
      (range): range is HdGapCoverage =>
        range.mode === 'gap' && range.sequenceKey === template.sequenceKey && range.branch === branch,
    );
    if (
      coverage &&
      coverage.gapLimit === gapLimit &&
      coverage.highestScannedIndex < nextIndex &&
      coverage.highestScannedIndex >= highestIssuedIndex &&
      !allPreviousBranch.some(({ address }) => refreshAddresses?.has(address))
    ) {
      return { addresses: allPreviousBranch, coverage };
    }
  }
  const toRefresh = allPreviousBranch.filter(
    (address) =>
      refreshAddresses?.has(address.address) ||
      (!reuseUnchanged && (
        address.index < nextIndex ||
        address.used ||
        address.utxos.length > 0 ||
        address.balance.totalSats !== 0
      )),
  );

  const refreshedByIndex = new Map<number, ScannedAddress>();
  if (toRefresh.length > 0) {
    progress?.reserve(toRefresh.length, template.sequenceKey, branch);
    const refreshed = await mapWithConcurrency(
      toRefresh,
      electrum.groupedSubscriptions ? DEFAULT_HD_GAP_LIMIT : SCAN_COLLECTION_CONCURRENCY,
      (address) =>
        scanAddress(
          address,
          electrum,
          includeHistory,
          runNetworkTask,
          control,
          progress,
          address,
          template.sequenceKey,
          branch,
        ),
    );
    refreshed.forEach((address, i) => refreshedByIndex.set(toRefresh[i]!.index, address));
  }

  const gapAddresses = allPreviousBranch.slice(0, nextIndex).map(
    (address) => refreshedByIndex.get(address.index) ?? address,
  );
  let consecutiveUnused = trailingUnusedCount(gapAddresses);
  while (consecutiveUnused < gapLimit || nextIndex <= highestIssuedIndex) {
    control.check();
    const remainingForGap = Math.max(0, gapLimit - consecutiveUnused);
    const remainingForIssued = Math.max(0, highestIssuedIndex - nextIndex + 1);
    const batchSize = Math.min(
      DEFAULT_HD_GAP_LIMIT,
      Math.max(remainingForGap, remainingForIssued),
    );
    const lastBatchIndex = nextIndex + batchSize - 1;
    if (lastBatchIndex > LEGACY_ACCOUNT_ONE_MAX_ALLOCATED_INDEX) {
      throw new TransparentScanRangeExhaustedError(template.sequenceKey, branch);
    }
    const indices = Array.from({ length: batchSize }, (_, offset) => nextIndex + offset);
    const derivedBatch = await deriveAddressBatch(
      sessionId,
      template,
      branch,
      indices,
      deriveAddresses,
      control,
    );
    progress?.reserve(derivedBatch.length, template.sequenceKey, branch);
    const scannedBatch = await settleAll(
      derivedBatch.map(async (derived) => {
        const previous = previousByIndex.get(derived.index);
        if (previous && previous.address !== derived.address) {
          throw new TransparentSnapshotIntegrityError('recovered address does not match the derived path');
        }
        // Gap extension may reach a manually recovered address in this scan.
        // Count it once and reuse any data already refreshed above.
        const cached = refreshedByIndex.get(derived.index) ?? (reuseUnchanged ? previous : undefined);
        if (cached) {
          progress?.complete(template.sequenceKey, branch);
          return cached;
        }
        return scanAddress(
          derived,
          electrum,
          includeHistory,
          runNetworkTask,
          control,
          progress,
          previous,
          template.sequenceKey,
          branch,
        );
      }),
    );
    gapAddresses.push(...scannedBatch);
    const lastUsedOffset = scannedBatch.reduce(
      (last, address, offset) => (address.used ? offset : last),
      -1,
    );
    consecutiveUnused =
      lastUsedOffset === -1
        ? consecutiveUnused + scannedBatch.length
        : scannedBatch.length - lastUsedOffset - 1;
    nextIndex += scannedBatch.length;
  }

  const addresses = [...gapAddresses];
  for (const address of allPreviousBranch) {
    if (address.index >= nextIndex) addresses.push(refreshedByIndex.get(address.index) ?? address);
  }
  return {
    addresses,
    coverage: createGapCoverage(template, branch, gapAddresses, gapLimit),
  };
};

export const scanTransparentHdWallet = async ({
  sessionId,
  sourceKind,
  electrum,
  deriveAddresses,
  gapLimit = DEFAULT_HD_GAP_LIMIT,
  includeHistory = true,
  previousSnapshot,
  issuedAddresses = [],
  refreshAddresses,
  reuseUnchanged = false,
  onProgress,
  confirmAddressEmpty,
  signal,
  maxConcurrentNetworkRequests = SCAN_NETWORK_CONCURRENCY,
}: {
  sessionId: string;
  sourceKind: HdSourceKind;
  electrum: ElectrumReader;
  deriveAddresses: HdAddressDeriver;
  gapLimit?: number;
  includeHistory?: boolean;
  previousSnapshot?: TransparentWalletSnapshot | null;
  issuedAddresses?: readonly HdScanRequirement[];
  refreshAddresses?: ReadonlySet<string>;
  reuseUnchanged?: boolean;
  onProgress?: TransparentScanProgressListener;
  confirmAddressEmpty?: ConfirmAddressEmpty;
  signal?: AbortSignal;
  maxConcurrentNetworkRequests?: number;
}): Promise<TransparentWalletSnapshot> => {
  if (sessionId.trim() === '') throw new Error('A crypto session is required for HD scan.');
  validateGapLimit(gapLimit);
  const issuedRequirements = normalizeIssuedRequirements(issuedAddresses);
  if (
    previousSnapshot &&
    (previousSnapshot.scanMode === 'single-key' ||
      previousSnapshot.sourceKind !== sourceKind)
  ) {
    throw new TransparentSnapshotIntegrityError(
      'previous snapshot does not match this HD gap scan',
    );
  }

  const control = createScanControl(signal, confirmAddressEmpty);
  control.check();
  const networkLimiter = createConcurrencyLimiter(maxConcurrentNetworkRequests);
  const runNetworkTask: NetworkTaskRunner = (task) =>
    networkLimiter.run(() => {
      control.check();
      return task();
    });
  const progress = createScanProgressTracker(onProgress);
  const branchTasks = HD_SCAN_TEMPLATES.flatMap((template) =>
    (['external', 'internal'] as const).map((branch) =>
      scanHdBranch(
        sessionId,
        template,
        branch,
        electrum,
        gapLimit,
        includeHistory,
        deriveAddresses,
        runNetworkTask,
        control,
        issuedRequirements.get(
          issuedRequirementKey({
            account: template.account,
            accountKey: template.key,
            branch,
          }),
        ) ?? -1,
        progress,
        previousSnapshot ?? undefined,
        refreshAddresses,
        reuseUnchanged,
      ).catch((caught) => {
        control.fail(caught);
        throw caught;
      }),
    ),
  );
  const results = await settleAll(branchTasks);
  control.check();
  const addresses = results.flatMap((result) => result.addresses);
  progress?.finish(addresses.length);
  const recoveryCoverage =
    previousSnapshot?.coverage.filter((coverage) => coverage.mode === 'explicit-range') ?? [];
  return buildSnapshot({
    sourceKind,
    scanMode: recoveryCoverage.length > 0 ? 'gap-with-recovery' : 'gap',
    addresses,
    gapLimit,
    coverage: [...results.map((result) => result.coverage), ...recoveryCoverage],
  });
};

export const scanSingleKeyWallet = async ({
  addresses,
  electrum,
  includeHistory = true,
  previousSnapshot,
  onProgress,
  confirmAddressEmpty,
  signal,
  maxConcurrentNetworkRequests = SCAN_NETWORK_CONCURRENCY,
}: {
  addresses: SingleKeyAddress[];
  electrum: ElectrumReader;
  includeHistory?: boolean;
  previousSnapshot?: TransparentWalletSnapshot | null;
  onProgress?: TransparentScanProgressListener;
  confirmAddressEmpty?: ConfirmAddressEmpty;
  signal?: AbortSignal;
  maxConcurrentNetworkRequests?: number;
}): Promise<TransparentWalletSnapshot> => {
  if (addresses.length < 1 || addresses.length > 4) {
    throw new Error('A single-key scan requires between one and four address encodings.');
  }
  if (
    previousSnapshot &&
    (previousSnapshot.scanMode !== 'single-key' ||
      previousSnapshot.sourceKind !== 'single-private-key')
  ) {
    throw new TransparentSnapshotIntegrityError(
      'previous snapshot does not match this single-key scan',
    );
  }

  const uniqueAddresses = new Set<string>();
  const derived: SingleKeyWalletAddress[] = addresses.map((address, keyAddressIndex) => {
    validatePublicAddressMaterial(address, address.scriptType);
    if (uniqueAddresses.has(address.address)) {
      throw new TransparentSnapshotIntegrityError('single-key address is duplicated');
    }
    uniqueAddresses.add(address.address);
    return {
      ownerKind: 'single-key',
      keyAddressIndex,
      scriptType: address.scriptType,
      publicKeyCompressed: address.publicKeyCompressed,
      address: address.address,
      publicKeyHex: address.publicKeyHex,
      scriptHex: address.scriptHex,
      ...(address.redeemScriptHex ? { redeemScriptHex: address.redeemScriptHex } : {}),
      ...(address.tapInternalKeyHex
        ? { tapInternalKeyHex: address.tapInternalKeyHex }
        : {}),
    };
  });
  const previousByIdentity = new Map(
    previousSnapshot?.addresses.map((address) => [addressIdentity(address), address]) ?? [],
  );
  const control = createScanControl(signal, confirmAddressEmpty);
  control.check();
  const networkLimiter = createConcurrencyLimiter(maxConcurrentNetworkRequests);
  const runNetworkTask: NetworkTaskRunner = (task) =>
    networkLimiter.run(() => {
      control.check();
      return task();
    });
  const progress = createScanProgressTracker(onProgress);
  progress?.reserve(derived.length);
  const scanned = await mapWithConcurrency(
    derived,
    SCAN_COLLECTION_CONCURRENCY,
    (address) =>
      scanAddress(
        address,
        electrum,
        includeHistory,
        runNetworkTask,
        control,
        progress,
        previousByIdentity.get(addressIdentity(address)),
      ),
  );
  control.check();
  progress?.finish(scanned.length);
  return buildSnapshot({
    sourceKind: 'single-private-key',
    scanMode: 'single-key',
    addresses: scanned,
    gapLimit: null,
    coverage: [{ mode: 'single-key', addressCount: scanned.length, complete: true }],
  });
};

/**
 * Reconciles a known subset of an already complete in-memory snapshot.
 *
 * This deliberately does not discover new HD indexes: callers may use it for
 * address-status notifications, pending confirmations and coinbase maturity,
 * while a normal gap scan remains the authority for discovery coverage.
 */
export const refreshTransparentWalletSnapshot = async ({
  snapshot,
  addresses,
  electrum,
  includeHistory = true,
  confirmAddressEmpty,
  signal,
  maxConcurrentNetworkRequests = SCAN_NETWORK_CONCURRENCY,
}: {
  snapshot: TransparentWalletSnapshot;
  addresses: readonly string[];
  electrum: ElectrumReader;
  includeHistory?: boolean;
  confirmAddressEmpty?: ConfirmAddressEmpty;
  signal?: AbortSignal;
  maxConcurrentNetworkRequests?: number;
}): Promise<TransparentWalletSnapshot> => {
  const requested = new Set(addresses);
  if (requested.size === 0) return snapshot;

  const previousByAddress = new Map(
    snapshot.addresses.map((address) => [address.address, address] as const),
  );
  for (const address of requested) {
    if (!previousByAddress.has(address)) {
      throw new TransparentSnapshotIntegrityError(
        'targeted refresh requested an address outside the scanned snapshot',
      );
    }
  }

  const control = createScanControl(signal, confirmAddressEmpty);
  control.check();
  const networkLimiter = createConcurrencyLimiter(maxConcurrentNetworkRequests);
  const runNetworkTask: NetworkTaskRunner = (task) =>
    networkLimiter.run(() => {
      control.check();
      return task();
    });
  const targets = snapshot.addresses.filter((address) => requested.has(address.address));
  const refreshed = await mapWithConcurrency(
    targets,
    SCAN_COLLECTION_CONCURRENCY,
    (address) =>
      scanAddress(
        address,
        electrum,
        includeHistory,
        runNetworkTask,
        control,
        undefined,
        address,
      ),
  );
  control.check();

  const refreshedByIdentity = new Map(
    refreshed.map((address) => [addressIdentity(address), address] as const),
  );
  return rebuildTransparentWalletSnapshot(
    snapshot,
    snapshot.addresses.map(
      (address) => refreshedByIdentity.get(addressIdentity(address)) ?? address,
    ),
  );
};

export type DeepRecoveryRange = Readonly<{
  account: 0 | 1;
  accountKey: HdAccountTemplate['key'];
  branch: HdBranch;
  fromIndex: number;
  toIndex: number;
}>;

const RECOVERY_DERIVATION_BATCH_SIZE = 50;
const GROUPED_RECOVERY_WINDOW = 2 * DEFAULT_HD_GAP_LIMIT;
const MAX_EXPLICIT_RECOVERY_ADDRESSES_PER_RUN = 10_000;

const mergeExplicitRangeCoverage = (
  coverage: readonly ExplicitRangeCoverage[],
): ExplicitRangeCoverage[] => {
  const groups = new Map<string, ExplicitRangeCoverage[]>();
  for (const item of coverage) {
    const key = `${item.sequenceKey}:${item.branch}`;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }

  return [...groups.values()].flatMap((group) => {
    const sorted = [...group].sort(
      (left, right) => left.fromIndex - right.fromIndex || left.toIndex - right.toIndex,
    );
    const merged: ExplicitRangeCoverage[] = [];
    for (const item of sorted) {
      const previous = merged.at(-1);
      if (previous && item.fromIndex <= previous.toIndex + 1) {
        previous.toIndex = Math.max(previous.toIndex, item.toIndex);
      } else {
        merged.push({ ...item });
      }
    }
    return merged;
  });
};

const resolveRecoveryTemplate = (range: DeepRecoveryRange) => {
  const template = HD_SCAN_TEMPLATES.find(
    (candidate) =>
      candidate.account === range.account && candidate.key === range.accountKey,
  );
  if (!template) {
    throw new Error(`Unknown HD recovery account/family: ${range.account}/${range.accountKey}.`);
  }
  return template;
};

export const scanTransparentHdRecoveryRanges = async ({
  sessionId,
  sourceKind,
  ranges,
  electrum,
  deriveAddresses,
  baseSnapshot,
  includeHistory = true,
  onProgress,
  confirmAddressEmpty,
  signal,
  maxConcurrentNetworkRequests = SCAN_NETWORK_CONCURRENCY,
}: {
  sessionId: string;
  sourceKind: HdSourceKind;
  ranges: readonly DeepRecoveryRange[];
  electrum: ElectrumReader;
  deriveAddresses: HdAddressDeriver;
  baseSnapshot?: TransparentWalletSnapshot | null;
  includeHistory?: boolean;
  onProgress?: TransparentScanProgressListener;
  confirmAddressEmpty?: ConfirmAddressEmpty;
  signal?: AbortSignal;
  maxConcurrentNetworkRequests?: number;
}): Promise<TransparentWalletSnapshot> => {
  if (sessionId.trim() === '') throw new Error('A crypto session is required for HD recovery.');
  if (ranges.length === 0) throw new Error('At least one HD recovery range is required.');
  if (baseSnapshot && baseSnapshot.sourceKind !== sourceKind) {
    throw new TransparentSnapshotIntegrityError(
      'base snapshot does not match this HD recovery',
    );
  }

  let requestedAddressCount = 0;
  const normalizedRanges = ranges.map((range) => {
    validateIndex(range.fromIndex, 'Recovery start index');
    validateIndex(range.toIndex, 'Recovery end index');
    if (range.fromIndex > range.toIndex) {
      throw new Error('Recovery start index must not exceed the end index.');
    }
    requestedAddressCount += range.toIndex - range.fromIndex + 1;
    return { range, template: resolveRecoveryTemplate(range) };
  });
  if (requestedAddressCount > MAX_EXPLICIT_RECOVERY_ADDRESSES_PER_RUN) {
    throw new Error(
      `One recovery run is limited to ${MAX_EXPLICIT_RECOVERY_ADDRESSES_PER_RUN} addresses.`,
    );
  }

  const rangeIdentities = new Set<string>();
  for (const { range, template } of normalizedRanges) {
    for (let index = range.fromIndex; index <= range.toIndex; index += 1) {
      const identity = deriveHdPath(template, range.branch, index);
      if (rangeIdentities.has(identity)) {
        throw new Error(`Recovery ranges overlap at ${identity}.`);
      }
      rangeIdentities.add(identity);
    }
  }

  const control = createScanControl(signal, confirmAddressEmpty);
  control.check();
  const networkLimiter = createConcurrencyLimiter(maxConcurrentNetworkRequests);
  const runNetworkTask: NetworkTaskRunner = (task) =>
    networkLimiter.run(() => {
      control.check();
      return task();
    });
  const progress = createScanProgressTracker(onProgress);
  const mergedByIdentity = new Map(
    baseSnapshot?.addresses.map((address) => [addressIdentity(address), address]) ?? [],
  );
  const explicitCoverage: ExplicitRangeCoverage[] = [];
  const batchSize = electrum.groupedSubscriptions
    ? GROUPED_RECOVERY_WINDOW
    : RECOVERY_DERIVATION_BATCH_SIZE;

  for (const { range, template } of normalizedRanges) {
    for (
      let batchStart = range.fromIndex;
      batchStart <= range.toIndex;
      batchStart += batchSize
    ) {
      control.check();
      const batchEnd = Math.min(
        range.toIndex,
        batchStart + batchSize - 1,
      );
      const indices = Array.from(
        { length: batchEnd - batchStart + 1 },
        (_, offset) => batchStart + offset,
      );
      const derived = await deriveAddressBatch(
        sessionId,
        template,
        range.branch,
        indices,
        deriveAddresses,
        control,
      );
      progress?.reserve(derived.length, template.sequenceKey, range.branch);
      const scanned = await mapWithConcurrency(
        derived,
        electrum.groupedSubscriptions ? GROUPED_RECOVERY_WINDOW : SCAN_COLLECTION_CONCURRENCY,
        (address) =>
          scanAddress(
            address,
            electrum,
            includeHistory,
            runNetworkTask,
            control,
            progress,
            mergedByIdentity.get(addressIdentity(address)),
            template.sequenceKey,
            range.branch,
          ),
      );
      for (const address of scanned) mergedByIdentity.set(addressIdentity(address), address);
    }
    explicitCoverage.push({
      mode: 'explicit-range',
      sequenceKey: template.sequenceKey,
      account: template.account,
      accountKey: template.key,
      branch: range.branch,
      fromIndex: range.fromIndex,
      toIndex: range.toIndex,
      complete: true,
    });
  }

  control.check();
  progress?.finish(requestedAddressCount);
  const gapCoverage =
    baseSnapshot?.coverage.filter((coverage) => coverage.mode === 'gap') ?? [];
  const mergedExplicitCoverage = mergeExplicitRangeCoverage([
    ...(baseSnapshot?.coverage.filter(
      (coverage): coverage is ExplicitRangeCoverage =>
        coverage.mode === 'explicit-range',
    ) ?? []),
    ...explicitCoverage,
  ]);
  return buildSnapshot({
    sourceKind,
    scanMode: gapCoverage.length > 0 ? 'gap-with-recovery' : 'explicit-range',
    addresses: [...mergedByIdentity.values()],
    gapLimit: baseSnapshot?.gapLimit ?? null,
    coverage: [...gapCoverage, ...mergedExplicitCoverage],
  });
};
