import { describe, expect, it, vi } from 'vitest';

import { DirtySyncQueue } from './syncDirtyQueue';

describe('dirty synchronization queue', () => {
  it('guarantees one trailing sync for events received while a sync is active', () => {
    const queue = new DirtySyncQueue();
    const requestSync = vi.fn();
    expect(
      queue.request(
        {
          silent: true,
          refreshAddresses: ['address-a'],
        },
        true,
        requestSync,
      ),
    ).toBe('deferred');
    expect(requestSync).not.toHaveBeenCalled();
    expect(queue.flush(false, requestSync)).toBe(true);
    expect(requestSync).toHaveBeenCalledOnce();
  });

  it('retains explicit addresses alongside a required full rescan', () => {
    const queue = new DirtySyncQueue();
    const requestSync = vi.fn();
    queue.request(
      { silent: true, refreshAddresses: ['address-a'] },
      true,
      requestSync,
    );
    queue.request({ silent: true, rescanGap: true }, true, requestSync);
    queue.flush(false, requestSync);
    expect(requestSync).toHaveBeenCalledWith({
      silent: true,
      rescanGap: true,
      refreshAddresses: ['address-a'],
    });
  });

  it('coalesces overlapping targets and preserves a visible refresh', () => {
    const queue = new DirtySyncQueue();
    const sync = vi.fn();
    queue.request({ silent: true, refreshAddresses: ['a', 'b'] }, true, sync);
    queue.request({ refreshAddresses: ['b', 'c'] }, true, sync);
    queue.request({ silent: true, refreshAddresses: ['a'] }, true, sync);
    expect(queue.flush(true, sync)).toBe(false);
    expect(queue.flush(false, sync)).toBe(true);
    expect(sync).toHaveBeenCalledExactlyOnceWith({
      silent: false,
      rescanGap: false,
      refreshAddresses: ['a', 'b', 'c'],
    });
    expect(queue.flush(false, sync)).toBe(false);
  });

  it('keeps an implicit gap scan and drops queued work on lock', () => {
    const queue = new DirtySyncQueue();
    const sync = vi.fn();
    queue.request({}, true, sync);
    queue.request({ silent: true, refreshAddresses: ['deep'] }, true, sync);
    queue.flush(false, sync);
    expect(sync).toHaveBeenCalledWith({
      silent: false,
      rescanGap: true,
      refreshAddresses: ['deep'],
    });
    queue.request({ refreshAddresses: ['old'] }, true, sync);
    queue.clear();
    expect(queue.flush(false, sync)).toBe(false);
  });
});
