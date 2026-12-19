import {
  type ElectrumConnectionState,
  FixedCoinElectrumClient,
  isSubscriptionStatus,
} from '../network/electrum';
import type {
  SingleKeyAddress,
  WalletSessionSummary,
} from '../crypto/workerProtocol';
import {
  DEFAULT_HD_GAP_LIMIT,
  type HdBranch,
  type HdScanRequirement,
} from '../domain/wallet-policy';
import {
  addressStatusNeedsHdDiscovery,
  scanSingleKeyWallet,
  scanTransparentHdRecoveryRanges,
  scanTransparentHdWallet,
  refreshTransparentWalletSnapshot,
  TransparentScanAbortedError,
  TransparentScanIncompleteError,
  TransparentBalanceMismatchError,
  type DeepRecoveryRange,
  type ElectrumReader,
  type HdAddressDeriver,
  type HdSourceKind,
  type TransparentScanProgress,
  type TransparentWalletSnapshot,
} from '../wallet/transparentScan';
import {
  acceptedTransactionAddresses,
  acceptedTransactionIsVisible,
  projectAcceptedTransparentTransaction,
  projectReplacementTransparentTransaction,
  type AcceptedTransparentTransaction,
} from '../wallet/transparentBroadcast';
import { isImmatureCoinbaseUtxo } from '../wallet/coinbaseMaturity';
import { DirtySyncQueue, type DirtySyncOptions } from './syncDirtyQueue';

const NOTIFICATION_WINDOW_MS = 25;
const BROADCAST_RECONCILIATION_MAX_RETRIES = 7;
const BROADCAST_RECONCILIATION_RETRY_MS = 250;

export type WalletElectrumPort = ElectrumReader & {
  connected: boolean;
  blockHeight: number;
  readonly currentServerUrl: string;
  broadcastTransaction?(txHex: string, expectedTxid?: string): Promise<string>;
  estimateFeeRate?(targetBlocks?: number): Promise<bigint>;
  connect(): Promise<void>;
  disconnect(reason?: Error): void;
  subscribeConnectionState(
    listener: (state: ElectrumConnectionState) => void,
  ): () => void;
  subscribeBlockHeight(
    listener: (height: number, previousHeight: number) => void,
  ): () => void;
  subscribeAddressStatus(
    address: string,
    listener: (status: string | null, address: string) => void,
  ): Promise<{ status: string | null; unsubscribe: () => void }>;
};

export type WalletNetworkSession = Readonly<{
  wallet: WalletSessionSummary;
  deriveAddresses?: HdAddressDeriver;
  getIssuedAddresses?: () => Promise<readonly HdScanRequirement[]>;
}>;

export type WalletNetworkStatus =
  | 'idle'
  | 'connecting'
  | 'scanning'
  | 'ready'
  | 'stale'
  | 'error';

export type WalletSnapshotRecord = Readonly<{
  status: 'fresh' | 'stale';
  staleReason?: 'network-error' | 'connection-lost' | 'reorg';
  serverUrl: string;
  observedBlockHeight: number;
  updatedAt: string;
  snapshot: TransparentWalletSnapshot;
}>;

export type WalletNetworkState = Readonly<{
  status: WalletNetworkStatus;
  record?: WalletSnapshotRecord;
  progress?: TransparentScanProgress;
  serverUrl: string;
  blockHeight: number;
  errorCode?: string;
}>;

type WalletNetworkListener = (state: WalletNetworkState) => void;
type AddressWatch = {
  unsubscribe?: () => void;
  status?: string | null;
  renew: boolean;
};
type StaleReason = NonNullable<WalletSnapshotRecord['staleReason']>;
type PendingBroadcastReconciliation = {
  transaction: AcceptedTransparentTransaction;
  addresses: string[];
  retries: number;
  competingOriginalTxid?: string;
};

const initialNetworkState = (): WalletNetworkState => ({
  status: 'idle',
  serverUrl: '',
  blockHeight: 0,
});

const classifyNetworkError = (caught: unknown) => {
  if (caught instanceof TransparentScanIncompleteError)
    return 'SCAN_INCOMPLETE';
  if (caught instanceof TransparentScanAbortedError) return 'SCAN_ABORTED';
  if (
    caught instanceof Error &&
    caught.name === 'ElectrumSessionUnhealthyError'
  ) {
    return 'ELECTRUM_SESSION_UNHEALTHY';
  }
  return 'NETWORK_SYNC_FAILED';
};

const freshRecord = (
  client: WalletElectrumPort,
  snapshot: TransparentWalletSnapshot,
): WalletSnapshotRecord => ({
  status: 'fresh',
  serverUrl: client.currentServerUrl,
  observedBlockHeight: client.blockHeight,
  updatedAt: new Date().toISOString(),
  snapshot,
});

const addressesNeedingBlockRefresh = (snapshot: TransparentWalletSnapshot) =>
  snapshot.addresses
    .filter(
      (address) =>
        address.balance.unconfirmedSats !== 0 ||
        address.history.some((entry) => entry.height <= 0) ||
        address.utxos.some(
          (utxo) => utxo.confirmations <= 0 || isImmatureCoinbaseUtxo(utxo),
        ),
    )
    .map(({ address }) => address);

export class WalletNetworkController {
  private readonly listeners = new Set<WalletNetworkListener>();
  private readonly dirtyQueue = new DirtySyncQueue();
  private state: WalletNetworkState = initialNetworkState();
  private generation = 0;
  private session: WalletNetworkSession | undefined;
  private client: WalletElectrumPort | undefined;
  private scanAbortController: AbortController | undefined;
  private syncPromise: Promise<void> | undefined;
  private notificationTimer?: ReturnType<typeof setTimeout>;
  private connectionUnsubscribe: (() => void) | undefined;
  private blockUnsubscribe: (() => void) | undefined;
  private readonly addressWatches = new Map<string, AddressWatch>();
  private pendingBroadcast: PendingBroadcastReconciliation | undefined;
  private broadcastReconciliationTimer:
    | ReturnType<typeof setTimeout>
    | undefined;

  constructor(
    private readonly createClient: () => WalletElectrumPort = () =>
      new FixedCoinElectrumClient(),
    private readonly gapLimit = DEFAULT_HD_GAP_LIMIT,
  ) {}

  getState(): WalletNetworkState {
    return this.state;
  }

  subscribe(listener: WalletNetworkListener): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => this.listeners.delete(listener);
  }

  async start(session: WalletNetworkSession): Promise<WalletNetworkState> {
    this.stop();
    const generation = this.generation;
    this.validateSession(session);
    this.session = session;

    const client = this.createClient();
    this.client = client;
    this.connectionUnsubscribe = client.subscribeConnectionState(
      (connection) => {
        if (generation === this.generation)
          this.handleConnectionState(connection);
      },
    );
    this.blockUnsubscribe = client.subscribeBlockHeight(
      (height, previousHeight) => {
        if (generation === this.generation)
          this.handleBlockHeight(height, previousHeight);
      },
    );
    this.publish({
      status: 'connecting',
      serverUrl: client.currentServerUrl,
      blockHeight: 0,
    });

    this.requestSync();
    await this.waitForIdle();
    if (generation !== this.generation) return this.state;
    if (this.state.status === 'error') {
      const code = this.state.errorCode ?? 'NETWORK_SYNC_FAILED';
      throw Object.assign(new Error(code), { code });
    }
    return this.state;
  }

  async refresh(): Promise<WalletNetworkState> {
    if (!this.session || !this.client)
      throw new Error('Wallet network session is not active.');
    this.requestSync();
    await this.waitForIdle();
    return this.state;
  }

  /**
   * Silently refreshes known wallet addresses, extending a gap only if needed.
   * This lets a short-lived transaction dialog follow mempool and confirmation
   * state without turning transaction tracking into a complete wallet scan.
   */
  async refreshKnownAddresses(
    addresses: readonly string[],
  ): Promise<WalletNetworkState> {
    const generation = this.generation;
    await this.waitForIdle();
    if (generation !== this.generation) throw new TransparentScanAbortedError();
    const snapshot = this.state.record?.snapshot;
    if (
      !this.session ||
      !this.client ||
      this.state.status !== 'ready' ||
      this.state.record?.status !== 'fresh' ||
      !snapshot
    ) {
      throw new Error('Wallet network session is not ready.');
    }
    const knownAddresses = new Set(
      snapshot.addresses.map(({ address }) => address),
    );
    const requested = [...new Set(addresses)];
    if (
      requested.length === 0 ||
      requested.some((address) => !knownAddresses.has(address))
    ) {
      throw new Error('Transaction tracking requires a known wallet address.');
    }
    this.requestSync({ silent: true, refreshAddresses: requested });
    await this.waitForIdle();
    return this.state;
  }

  async estimateHighPriorityFeeRate(): Promise<bigint> {
    await this.waitForIdle();
    const client = this.client;
    if (
      !client?.connected ||
      !client.estimateFeeRate ||
      this.state.status !== 'ready' ||
      this.state.record?.status !== 'fresh'
    ) {
      throw new Error(
        'A fresh connected wallet is required before estimating fees.',
      );
    }
    return client.estimateFeeRate(1);
  }

  async recoverRanges(
    ranges: readonly DeepRecoveryRange[],
  ): Promise<WalletNetworkState> {
    const generation = this.generation;
    await this.waitForIdle();
    if (generation !== this.generation) throw new TransparentScanAbortedError();
    const session = this.session;
    const client = this.client;
    if (
      !session ||
      !client ||
      !session.wallet.hd ||
      !session.deriveAddresses ||
      this.state.record?.status !== 'fresh'
    ) {
      throw new Error('Deep recovery requires an active HD wallet session.');
    }
    await this.trackOperation(
      this.performRecoveryRanges(ranges, generation, session, client),
    );
    await this.waitForIdle();
    return this.state;
  }

  async broadcastTransaction(
    txHex: string,
    expectedTxid: string,
    walletTransaction?: Omit<AcceptedTransparentTransaction, 'txid'>,
  ): Promise<string> {
    const generation = this.generation;
    await this.waitForIdle();
    if (generation !== this.generation) throw new TransparentScanAbortedError();
    const client = this.client;
    const snapshot = this.state.record?.snapshot;
    if (
      !client?.connected ||
      !client.broadcastTransaction ||
      this.state.status !== 'ready' ||
      this.state.record?.status !== 'fresh' ||
      !snapshot
    ) {
      throw new Error('A fresh connected wallet is required before broadcast.');
    }
    const acceptedTransaction = walletTransaction
      ? {
          txid: expectedTxid.toLowerCase(),
          inputs: walletTransaction.inputs,
          outputs: walletTransaction.outputs,
        }
      : undefined;
    const projectedSnapshot = acceptedTransaction
      ? projectAcceptedTransparentTransaction(snapshot, acceptedTransaction)
      : undefined;

    let txid = '';
    await this.trackOperation(
      Promise.resolve().then(async () => {
        this.assertBroadcastSession(generation, client);
        txid = await client.broadcastTransaction!(txHex, expectedTxid);
        if (generation !== this.generation)
          throw new TransparentScanAbortedError();
        // Keep the accepted txid but never project onto a stale chain tip.
        if (!client.connected || this.state.record?.status !== 'fresh') return;
        if (acceptedTransaction && projectedSnapshot) {
          const transaction = {
            ...acceptedTransaction,
            txid: txid.toLowerCase(),
          };
          const addresses = acceptedTransactionAddresses(transaction);
          this.clearBroadcastReconciliation();
          this.pendingBroadcast = { transaction, addresses, retries: 0 };
          this.publish({
            status: 'ready',
            record: freshRecord(client, projectedSnapshot),
            serverUrl: client.currentServerUrl,
            blockHeight: client.blockHeight,
          });
          this.requestSync({ silent: true, refreshAddresses: addresses });
        } else {
          this.requestSync();
        }
      }),
    );
    if (!txid) throw new Error('Electrum did not return a transaction id.');
    if (!acceptedTransaction) await this.waitForIdle();
    return txid;
  }

  async broadcastReplacementTransaction(
    txHex: string,
    expectedTxid: string,
    originalTransaction: AcceptedTransparentTransaction,
    replacementTransaction: Omit<AcceptedTransparentTransaction, 'txid'>,
  ): Promise<string> {
    const generation = this.generation;
    await this.waitForIdle();
    if (generation !== this.generation) throw new TransparentScanAbortedError();
    const client = this.client;
    const snapshot = this.state.record?.snapshot;
    if (
      !client?.connected ||
      !client.broadcastTransaction ||
      this.state.status !== 'ready' ||
      this.state.record?.status !== 'fresh' ||
      !snapshot
    ) {
      throw new Error(
        'A fresh connected wallet is required before replacement.',
      );
    }
    const replacement = {
      txid: expectedTxid.toLowerCase(),
      inputs: replacementTransaction.inputs,
      outputs: replacementTransaction.outputs,
    };
    const projectedSnapshot = projectReplacementTransparentTransaction(
      snapshot,
      originalTransaction,
      replacement,
    );

    let txid = '';
    await this.trackOperation(
      Promise.resolve().then(async () => {
        this.assertBroadcastSession(generation, client);
        txid = await client.broadcastTransaction!(txHex, expectedTxid);
        if (generation !== this.generation)
          throw new TransparentScanAbortedError();
        // Keep the accepted txid but never project onto a stale chain tip.
        if (!client.connected || this.state.record?.status !== 'fresh') return;
        const accepted = { ...replacement, txid: txid.toLowerCase() };
        const addresses = [
          ...new Set([
            ...acceptedTransactionAddresses(originalTransaction),
            ...acceptedTransactionAddresses(accepted),
          ]),
        ];
        this.clearBroadcastReconciliation();
        this.pendingBroadcast = {
          transaction: accepted,
          addresses,
          retries: 0,
          competingOriginalTxid: originalTransaction.txid.toLowerCase(),
        };
        this.publish({
          status: 'ready',
          record: freshRecord(client, projectedSnapshot),
          serverUrl: client.currentServerUrl,
          blockHeight: client.blockHeight,
        });
        this.requestSync({ silent: true, refreshAddresses: addresses });
      }),
    );
    if (!txid)
      throw new Error('Electrum did not return a replacement transaction id.');
    return txid;
  }

  private assertBroadcastSession(
    generation: number,
    client: WalletElectrumPort,
  ) {
    if (
      generation !== this.generation ||
      !client.connected ||
      this.state.record?.status !== 'fresh'
    ) {
      throw new TransparentScanAbortedError();
    }
  }

  async waitForIdle(): Promise<void> {
    while (this.notificationTimer !== undefined || this.syncPromise) {
      if (this.notificationTimer !== undefined) this.drainPendingWork();
      await this.syncPromise;
    }
  }

  stop(): void {
    this.generation += 1;
    this.scanAbortController?.abort();
    this.scanAbortController = undefined;
    this.cancelNotifications();
    this.clearBroadcastReconciliation();
    this.clearAddressSubscriptions();
    this.connectionUnsubscribe?.();
    this.connectionUnsubscribe = undefined;
    this.blockUnsubscribe?.();
    this.blockUnsubscribe = undefined;
    this.client?.disconnect();
    this.client = undefined;
    this.session = undefined;
    this.syncPromise = undefined;
    this.publish(initialNetworkState());
  }

  close(): void {
    this.stop();
    this.listeners.clear();
  }

  private validateSession(session: WalletNetworkSession) {
    if (session.wallet.sessionId.trim() === '') {
      throw new Error('A wallet session identifier is required.');
    }
    if (session.wallet.hd && !session.deriveAddresses) {
      throw new Error(
        'HD wallet network sessions require the Worker derivation port.',
      );
    }
    if (!session.wallet.hd && session.wallet.source !== 'single-private-key') {
      throw new Error('Unsupported non-HD wallet network source.');
    }
    if (!session.wallet.hd && session.getIssuedAddresses) {
      throw new Error('Single-key wallets cannot have HD address allocations.');
    }
  }

  private requestSync(options: DirtySyncOptions = { rescanGap: true }) {
    this.dirtyQueue.request(
      options,
      Boolean(this.syncPromise || this.notificationTimer !== undefined),
      (requested) => this.launchSync(requested),
    );
  }

  private launchSync(options: DirtySyncOptions) {
    if (this.syncPromise || !this.session || !this.client) return;
    const generation = this.generation;
    void this.trackOperation(
      Promise.resolve().then(() => {
        if (generation === this.generation) return this.performSync(options);
      }),
    );
  }

  private trackOperation(active: Promise<void>) {
    if (this.syncPromise)
      throw new Error('Wallet network work is already active.');
    const tracked = active.finally(() => {
      if (this.syncPromise !== tracked) return;
      this.syncPromise = undefined;
      this.drainPendingWork();
    });
    this.syncPromise = tracked;
    return tracked;
  }

  // One bounded window per idle burst. During an operation the dirty queue
  // already combines all changes into a single trailing reconciliation.
  private queueNotification(addresses: readonly string[]) {
    if (!this.syncPromise && this.notificationTimer === undefined) {
      this.notificationTimer = setTimeout(
        () => this.drainPendingWork(),
        NOTIFICATION_WINDOW_MS,
      );
    }
    this.requestSync({ silent: true, refreshAddresses: addresses });
  }

  private cancelNotifications() {
    clearTimeout(this.notificationTimer);
    this.notificationTimer = undefined;
    this.dirtyQueue.clear();
  }

  private drainPendingWork() {
    clearTimeout(this.notificationTimer);
    this.notificationTimer = undefined;
    this.dirtyQueue.flush(Boolean(this.syncPromise), (options) =>
      this.launchSync(options),
    );
  }

  private async performSync(options: DirtySyncOptions): Promise<void> {
    const generation = this.generation;
    const session = this.session;
    const client = this.client;
    if (!session || !client) return;
    const abortController = new AbortController();
    this.scanAbortController = abortController;
    const silent = options.silent === true && Boolean(this.state.record);
    if (!silent) {
      this.publish({
        ...this.state,
        status: client.connected ? 'scanning' : 'connecting',
        serverUrl: client.currentServerUrl,
        progress: undefined,
        errorCode: undefined,
      });
    }

    try {
      await client.connect();
      if (generation !== this.generation || abortController.signal.aborted)
        throw new TransparentScanAbortedError();
      if (!silent) {
        this.publish({
          ...this.state,
          status: 'scanning',
          serverUrl: client.currentServerUrl,
          blockHeight: client.blockHeight,
        });
      }
      const onProgress = silent
        ? undefined
        : (progress: TransparentScanProgress) =>
            this.reportScanProgress(generation, progress);
      const confirmAddressEmpty = (address: string) =>
        this.subscribeNewAddress(address, generation, abortController.signal);
      let snapshot: TransparentWalletSnapshot;
      const previousRecord = this.state.record;
      const previousSnapshot = previousRecord?.snapshot;
      const refreshAddresses = new Set([
        ...(options.refreshAddresses ?? []),
        ...(this.pendingBroadcast?.addresses ?? []),
      ]);
      // Discarding an incomplete broadcast snapshot must not discard an
      // unrelated payment which was included in this same refresh.
      if (
        this.pendingBroadcast &&
        this.pendingBroadcast.addresses.length !== refreshAddresses.size
      ) {
        this.pendingBroadcast.addresses = [...refreshAddresses];
      }
      if (previousRecord?.status === 'stale') {
        // Restore sparse manual ranges in the same scan as the gap, before
        // publishing a fresh balance. An earlier failed read can also leave a
        // payment known only to the watch, not yet to the snapshot.
        for (const { address } of previousRecord.snapshot.addresses) {
          const watch = this.addressWatches.get(address);
          if (
            !watch ||
            watch.status != null ||
            watch.renew ||
            previousRecord.staleReason === 'reorg'
          ) {
            refreshAddresses.add(address);
          }
        }
      }
      const targets =
        previousSnapshot?.addresses.filter((address) =>
          refreshAddresses.has(address.address),
        ) ?? [];
      const incremental =
        previousRecord?.status === 'fresh' &&
        !options.rescanGap &&
        refreshAddresses.size > 0 &&
        targets.length === refreshAddresses.size;
      // A first payment may extend a branch. Other watched addresses remain current
      // until their own notification or an authoritative full refresh.
      const targeted =
        incremental &&
        !targets.some((address) =>
          addressStatusNeedsHdDiscovery(previousRecord.snapshot, address),
        );
      if (targeted) {
        snapshot = await refreshTransparentWalletSnapshot({
          snapshot: previousRecord.snapshot,
          addresses: [...refreshAddresses],
          electrum: client,
          confirmAddressEmpty,
          signal: abortController.signal,
        });
      } else if (session.wallet.hd) {
        const issuedAddresses = (await session.getIssuedAddresses?.()) ?? [];
        snapshot = await scanTransparentHdWallet({
          sessionId: session.wallet.sessionId,
          sourceKind: session.wallet.source as HdSourceKind,
          electrum: client,
          deriveAddresses: session.deriveAddresses!,
          gapLimit: this.gapLimit,
          previousSnapshot,
          issuedAddresses,
          refreshAddresses,
          reuseUnchanged: incremental,
          confirmAddressEmpty,
          signal: abortController.signal,
          onProgress,
        });
      } else {
        snapshot = await scanSingleKeyWallet({
          addresses: session.wallet.primaryAddresses as SingleKeyAddress[],
          electrum: client,
          confirmAddressEmpty,
          previousSnapshot,
          signal: abortController.signal,
          onProgress,
        });
      }
      if (
        generation !== this.generation ||
        abortController.signal.aborted ||
        !client.connected
      ) {
        throw new TransparentScanAbortedError();
      }
      const pendingBroadcast = this.pendingBroadcast;
      const competingOriginalConfirmed = Boolean(
        pendingBroadcast?.competingOriginalTxid &&
        snapshot.history.some(
          ({ txid, height }) =>
            txid.toLowerCase() ===
              pendingBroadcast.competingOriginalTxid?.toLowerCase() &&
            height > 0,
        ),
      );
      if (
        pendingBroadcast &&
        !acceptedTransactionIsVisible(snapshot, pendingBroadcast.transaction) &&
        !competingOriginalConfirmed
      ) {
        this.scheduleBroadcastReconciliation(pendingBroadcast);
        return;
      }
      if (pendingBroadcast) this.clearBroadcastReconciliation();
      const record = freshRecord(client, snapshot);
      this.publish({
        status: 'ready',
        record,
        serverUrl: client.currentServerUrl,
        blockHeight: client.blockHeight,
      });
    } catch (caught) {
      if (
        !abortController.signal.aborted &&
        this.pendingBroadcast &&
        caught instanceof TransparentBalanceMismatchError
      ) {
        this.scheduleBroadcastReconciliation(this.pendingBroadcast);
        return;
      }
      if (!abortController.signal.aborted || !this.state.record)
        this.publishFailure(caught, 'network-error', generation);
    } finally {
      if (generation === this.generation) this.pruneAddressWatches();
      if (this.scanAbortController === abortController)
        this.scanAbortController = undefined;
    }
  }

  private async performRecoveryRanges(
    ranges: readonly DeepRecoveryRange[],
    generation: number,
    session: WalletNetworkSession,
    client: WalletElectrumPort,
  ): Promise<void> {
    const abortController = new AbortController();
    this.scanAbortController = abortController;
    this.publish({ ...this.state, status: 'scanning', progress: undefined });
    try {
      await client.connect();
      const confirmAddressEmpty = (address: string) =>
        this.subscribeNewAddress(address, generation, abortController.signal);
      const snapshot = await scanTransparentHdRecoveryRanges({
        sessionId: session.wallet.sessionId,
        sourceKind: session.wallet.source as HdSourceKind,
        ranges,
        electrum: client,
        deriveAddresses: session.deriveAddresses!,
        baseSnapshot: this.state.record?.snapshot,
        confirmAddressEmpty,
        signal: abortController.signal,
        onProgress: (progress) => this.reportScanProgress(generation, progress),
      });
      if (
        generation !== this.generation ||
        abortController.signal.aborted ||
        !client.connected
      ) {
        throw new TransparentScanAbortedError();
      }
      const record = freshRecord(client, snapshot);
      this.publish({
        status: 'ready',
        record,
        serverUrl: client.currentServerUrl,
        blockHeight: client.blockHeight,
      });
    } catch (caught) {
      if (!abortController.signal.aborted || !this.state.record)
        this.publishFailure(caught, 'network-error', generation);
    } finally {
      if (generation === this.generation) this.pruneAddressWatches();
      if (this.scanAbortController === abortController)
        this.scanAbortController = undefined;
    }
  }

  private reportScanProgress(
    generation: number,
    progress: TransparentScanProgress,
  ) {
    if (generation !== this.generation || !progress.scheduledAddresses) return;
    const percent = (value: TransparentScanProgress) =>
      Math.min(
        99,
        Math.round((100 * value.completedAddresses) / value.scheduledAddresses),
      );
    // Keep the existing UI contract. Scheduling another HD window must not
    // move the bar backwards or render hundreds of identical percentages.
    if (
      !this.state.progress ||
      percent(progress) > percent(this.state.progress)
    ) {
      this.publish({ ...this.state, progress });
    }
  }

  /** A subscription response can establish emptiness once. Later reads remain authoritative. */
  private async subscribeNewAddress(
    address: string,
    generation: number,
    signal: AbortSignal,
  ) {
    const client = this.client;
    if (!client?.connected || signal.aborted || generation !== this.generation)
      throw new TransparentScanAbortedError();

    const existing = this.addressWatches.get(address);
    if (existing) {
      if (!existing.renew || !existing.unsubscribe) return false;
      existing.unsubscribe();
    }
    const watch: AddressWatch = { renew: false };
    this.addressWatches.set(address, watch);
    try {
      const subscription = await client.subscribeAddressStatus(
        address,
        (status) => {
          if (this.addressWatches.get(address) !== watch) return;
          watch.status = status;
          // ElectrumX can send null when it drops a watch. Re-subscribe before
          // trusting emptiness, even if its last notification was null.
          if (status === null) watch.renew = true;
          this.resetBroadcastReconciliationRetries(address);
          // Before the initial reply this scan will already read the address.
          if (watch.unsubscribe || watch.renew)
            this.queueNotification([address]);
        },
      );
      if (
        this.addressWatches.get(address) !== watch ||
        signal.aborted ||
        !client.connected
      ) {
        subscription.unsubscribe();
        throw new TransparentScanAbortedError();
      }
      if (!isSubscriptionStatus(subscription.status)) {
        subscription.unsubscribe();
        throw new Error('Invalid Electrum subscription status.');
      }
      watch.unsubscribe = subscription.unsubscribe;
      if (watch.status !== undefined) return false;
      watch.status = subscription.status;
      return subscription.status === null;
    } catch (error) {
      if (this.addressWatches.get(address) === watch)
        this.addressWatches.delete(address);
      throw error;
    }
  }

  private pruneAddressWatches() {
    const retained = this.state.record?.snapshot.addresses;
    if (
      this.state.status === 'ready' &&
      retained?.length === this.addressWatches.size
    )
      return;
    const addresses = new Set(retained?.map(({ address }) => address));
    for (const [address, watch] of this.addressWatches) {
      if (!addresses.has(address)) {
        watch.unsubscribe?.();
        this.addressWatches.delete(address);
      }
    }
  }

  private clearAddressSubscriptions() {
    for (const watch of this.addressWatches.values()) watch.unsubscribe?.();
    this.addressWatches.clear();
  }

  private clearBroadcastReconciliation() {
    if (this.broadcastReconciliationTimer !== undefined) {
      clearTimeout(this.broadcastReconciliationTimer);
      this.broadcastReconciliationTimer = undefined;
    }
    this.pendingBroadcast = undefined;
  }

  private resetBroadcastReconciliationRetries(address?: string) {
    const pending = this.pendingBroadcast;
    if (!pending || (address && !pending.addresses.includes(address))) return;
    pending.retries = 0;
  }

  private scheduleBroadcastReconciliation(
    pending: PendingBroadcastReconciliation,
  ) {
    if (
      this.pendingBroadcast !== pending ||
      this.broadcastReconciliationTimer !== undefined ||
      pending.retries >= BROADCAST_RECONCILIATION_MAX_RETRIES
    ) {
      return;
    }
    pending.retries += 1;
    const delay = Math.min(
      1_500,
      BROADCAST_RECONCILIATION_RETRY_MS * pending.retries,
    );
    this.broadcastReconciliationTimer = setTimeout(() => {
      this.broadcastReconciliationTimer = undefined;
      if (this.pendingBroadcast !== pending) return;
      this.requestSync({ silent: true, refreshAddresses: pending.addresses });
    }, delay);
  }

  private handleConnectionState(connection: ElectrumConnectionState) {
    if (!connection.connected) {
      this.scanAbortController?.abort();
      this.cancelNotifications();
      this.clearAddressSubscriptions();
      this.markCurrentRecordStale('connection-lost');
    } else if (
      connection.reconnected &&
      (!this.scanAbortController || this.scanAbortController.signal.aborted)
    ) {
      this.requestSync();
    }
  }

  private handleBlockHeight(height: number, previousHeight: number) {
    if (height <= previousHeight) {
      this.markCurrentRecordStale('reorg');
      this.scanAbortController?.abort();
      this.requestSync();
      return;
    }

    this.publish({ ...this.state, blockHeight: height });
    const snapshot = this.state.record?.snapshot;
    if (!snapshot) return;
    this.resetBroadcastReconciliationRetries();
    const pendingAddresses = addressesNeedingBlockRefresh(snapshot);
    if (pendingAddresses.length > 0) {
      this.queueNotification(pendingAddresses);
    }
  }

  private markCurrentRecordStale(reason: StaleReason) {
    const record = this.state.record;
    if (!record) return;
    this.publish({
      ...this.state,
      status: 'stale',
      record: { ...record, status: 'stale', staleReason: reason },
      errorCode: reason === 'reorg' ? 'CHAIN_REORG' : 'ELECTRUM_DISCONNECTED',
    });
  }

  private publishFailure(
    caught: unknown,
    reason: StaleReason,
    generation: number,
  ) {
    if (generation !== this.generation) return;
    const current = this.state.record;
    const record = current
      ? { ...current, status: 'stale' as const, staleReason: reason }
      : undefined;
    this.publish({
      status: record ? 'stale' : 'error',
      ...(record ? { record } : {}),
      serverUrl: this.client?.currentServerUrl ?? this.state.serverUrl,
      blockHeight: this.client?.blockHeight ?? this.state.blockHeight,
      errorCode: classifyNetworkError(caught),
    });
  }

  private publish(state: WalletNetworkState) {
    this.state = state;
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch {
        // A view listener must never interrupt in-memory chain reconciliation.
      }
    }
  }
}

export type { DeepRecoveryRange, HdBranch };
