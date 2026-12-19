export type DirtySyncOptions = {
  silent?: boolean;
  refreshAddresses?: readonly string[];
  rescanGap?: boolean;
};

type RequestSync = (options: DirtySyncOptions) => void;

const needsGapScan = (options: DirtySyncOptions) =>
  Boolean(options.rescanGap || !options.refreshAddresses?.length);

export class DirtySyncQueue {
  private pending: {
    silent: boolean;
    rescanGap: boolean;
    addresses: Set<string>;
  } | null = null;

  request(
    options: DirtySyncOptions,
    syncInFlight: boolean,
    requestSync: RequestSync,
  ): 'requested' | 'deferred' {
    if (!syncInFlight) {
      requestSync(options);
      return 'requested';
    }

    // Keep explicit targets even if this burst also requires gap discovery.
    // A long recovery can produce many notifications for the same address.
    const pending = (this.pending ??= {
      silent: true,
      rescanGap: false,
      addresses: new Set<string>(),
    });
    pending.silent &&= Boolean(options.silent);
    pending.rescanGap ||= needsGapScan(options);
    for (const address of options.refreshAddresses ?? [])
      pending.addresses.add(address);
    return 'deferred';
  }

  flush(syncInFlight: boolean, requestSync: RequestSync): boolean {
    if (syncInFlight || !this.pending) return false;
    const { addresses, silent, rescanGap } = this.pending;
    this.pending = null;
    requestSync({ silent, rescanGap, refreshAddresses: [...addresses] });
    return true;
  }

  clear(): void {
    this.pending = null;
  }
}
