import { afterEach, describe, expect, it, vi } from 'vitest';
import { bech32, bech32m } from 'bech32';

import {
  addressToElectrumScripthash,
  ELECTRUM_MAX_MESSAGE_CHARACTERS,
  ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS,
  ElectrumInvalidResponseError,
  electrumScripthashFromScript,
  FixedCoinElectrumClient,
  FIX_ELECTRUM_SERVERS,
  scriptPubKeyForFixedCoinAddress,
} from './electrum';
import { FIX_ELECTRUM_WSS_ORIGINS } from './electrumServers';

const ADDRESS = 'fix1qcr8te4kr609gcawutmrza0j4xv80jy8zr9mwjd';
const FEATURES = { genesis_hash: '000008e19a0f9124269e897bdcff8ef981fa2d563431df80ca27bc4a1373efd6' };
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

describe('FixedCoin Electrum helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the audited FixedCoin endpoint WSS-only', () => {
    expect(FIX_ELECTRUM_SERVERS).toEqual([
      { host: 'electrumx.fixedcoin.org', port: 50004, protocol: 'wss', priority: 1 },
    ]);
    expect(
      FIX_ELECTRUM_SERVERS.map(({ host, port }) => `wss://${host}:${port}`),
    ).toEqual(FIX_ELECTRUM_WSS_ORIGINS);
  });

  it('decodes the public-key descriptor vectors verified against FixedCoin Core 29.1.3', () => {
    // Core deriveaddresses for pkh(G), sh(wpkh(G)) and wpkh(G), where G is
    // the public secp256k1 generator. No wallet or spending key is involved.
    const vectors = [
      ['b1sYGBu5FKdxkL5FCSeJygmkchViYCqAq', '76a914751e76e8199196d454941c45d1b3a323f1433bd688ac'],
      ['1JEKB1HSaTB8d2fr528v3URQVm5ajMZviw', 'a914bcfeb728b584253d5f3f70bcb780e9ef218a68f487'],
      ['fix1qw508d6qejxtdg4y5r3zarvary0c5xw7k7dgkay', '0014751e76e8199196d454941c45d1b3a323f1433bd6'],
    ] as const;
    for (const [address, script] of vectors) {
      expect(toHex(scriptPubKeyForFixedCoinAddress(address))).toBe(script);
    }
    expect(() => scriptPubKeyForFixedCoinAddress('3JvL6Ymt8MVWiCNHC7oWU6nLeHNJKLZGLN')).toThrow();
    expect(() => scriptPubKeyForFixedCoinAddress('nito1qw508d6qejxtdg4y5r3zarvary0c5xw7kfauqqr')).toThrow();
  });

  it('builds the P2WPKH script and reversed SHA-256 scripthash used by ElectrumX', () => {
    const script = scriptPubKeyForFixedCoinAddress(ADDRESS);
    expect(toHex(script)).toBe('0014c0cebcd6c3d3ca8c75dc5ec62ebe55330ef910e2');
    expect(electrumScripthashFromScript(script)).toBe(
      '6e4f16236139f15046b38f399a683fb2aa8edf5fd128b3e5db017fb0ac74078a',
    );
    expect(addressToElectrumScripthash(ADDRESS)).toBe(
      '6e4f16236139f15046b38f399a683fb2aa8edf5fd128b3e5db017fb0ac74078a',
    );
  });

  it('accepts only canonical public witness versions and program lengths', () => {
    const wrongP2wpkhLength = bech32.encode(
      'fix',
      [0, ...bech32.toWords(Uint8Array.from({ length: 32 }, () => 1))],
    );
    const wrongTaprootLength = bech32m.encode(
      'fix',
      [1, ...bech32.toWords(Uint8Array.from({ length: 20 }, () => 2))],
    );
    const wrongWitnessVersion = bech32m.encode(
      'fix',
      [2, ...bech32.toWords(Uint8Array.from({ length: 32 }, () => 3))],
    );

    expect(() => scriptPubKeyForFixedCoinAddress(wrongP2wpkhLength)).toThrow(
      'Invalid public witness address',
    );
    expect(() => scriptPubKeyForFixedCoinAddress(wrongTaprootLength)).toThrow(
      'Invalid public witness address',
    );
    expect(() => scriptPubKeyForFixedCoinAddress(wrongWitnessVersion)).toThrow(
      'Private address unavailable',
    );
    expect(() =>
      scriptPubKeyForFixedCoinAddress(`${ADDRESS.slice(0, 8).toUpperCase()}${ADDRESS.slice(8)}`),
    ).toThrow('mixed-case');
    expect(toHex(scriptPubKeyForFixedCoinAddress(ADDRESS.toUpperCase()))).toBe(
      toHex(scriptPubKeyForFixedCoinAddress(ADDRESS)),
    );
  });

  it('notifies advances, lower reorg heights and same-height header changes', () => {
    const client = new FixedCoinElectrumClient();
    client.blockHeight = 100;
    const updates: [number, number][] = [];
    const unsubscribe = client.subscribeBlockHeight((height, previous) =>
      updates.push([height, previous]),
    );
    const handleMessage = (
      client as unknown as { handleMessage(raw: string): void }
    ).handleMessage.bind(client);

    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 100, hex: 'aa' }] }),
    );
    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 101, hex: 'bb' }] }),
    );
    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 101, hex: 'cc' }] }),
    );
    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 99, hex: 'dd' }] }),
    );
    unsubscribe();

    expect(updates).toEqual([
      [101, 100],
      [101, 101],
      [99, 101],
    ]);
  });

  it('converts the next-block Electrum estimate from coin/kB to satoshi/vByte', async () => {
    const client = new FixedCoinElectrumClient();
    const requestSpy = vi
      .spyOn(client, 'request')
      .mockResolvedValueOnce(0.00002);

    await expect(client.estimateFeeRate(1)).resolves.toBe(BigInt(2));
    expect(requestSpy).toHaveBeenCalledWith('blockchain.estimatefee', [1]);

    requestSpy.mockResolvedValueOnce(-1);
    await expect(client.estimateFeeRate(1)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );
  });

  it('rejects malformed financial RPC responses instead of inventing values', async () => {
    const client = new FixedCoinElectrumClient();
    const requestSpy = vi
      .spyOn(client, 'request')
      .mockResolvedValue({ confirmed: '100', unconfirmed: 0 });

    await expect(client.getAddressBalance(ADDRESS)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    requestSpy.mockResolvedValueOnce([
      { tx_hash: 'not-a-txid', tx_pos: 0, value: 1, height: 1 },
    ]);
    await expect(client.getAddressUtxos(ADDRESS)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    requestSpy.mockResolvedValueOnce([
      { tx_hash: 'ab'.repeat(32), height: Number.NaN },
    ]);
    await expect(client.getAddressHistory(ADDRESS)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    requestSpy.mockResolvedValueOnce('not-transaction-hex');
    await expect(client.getTransactionHex('ab'.repeat(32))).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    const handleMessage = (
      client as unknown as { handleMessage(raw: string): void }
    ).handleMessage.bind(client);
    expect(() => handleMessage('null')).toThrow(ElectrumInvalidResponseError);
    expect(() =>
      handleMessage(
        JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{}] }),
      ),
    ).toThrow(ElectrumInvalidResponseError);
  });

  it('bounds hostile WebSocket messages, transaction payloads and subscription hashes', async () => {
    const client = new FixedCoinElectrumClient();
    client.blockHeight = 321;
    const handleMessage = (
      client as unknown as { handleMessage(raw: string): void }
    ).handleMessage.bind(client);

    expect(() => handleMessage(' '.repeat(ELECTRUM_MAX_MESSAGE_CHARACTERS + 1))).toThrow(
      ElectrumInvalidResponseError,
    );
    expect(() =>
      handleMessage(JSON.stringify({ id: 1.5, result: null })),
    ).toThrow(ElectrumInvalidResponseError);
    expect(() =>
      handleMessage({
        toString: () => JSON.stringify({
          method: 'blockchain.scripthash.subscribe',
          params: ['ab'.repeat(32), 'not-a-status-hash'],
        }),
      }.toString()),
    ).toThrow(ElectrumInvalidResponseError);
    expect(() =>
      handleMessage(JSON.stringify({
        method: 'blockchain.scripthash.subscribe',
        params: ['not-a-scripthash', null],
      })),
    ).toThrow(ElectrumInvalidResponseError);
    for (const malformed of [
      '{}',
      JSON.stringify({ method: '', params: [] }),
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [null] }),
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: -1 }] }),
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: '321' }] }),
    ]) {
      try {
        handleMessage(malformed);
      } catch (error) {
        expect(error).toBeInstanceOf(ElectrumInvalidResponseError);
      }
      expect(client.blockHeight).toBe(321);
    }

    const requestSpy = vi.spyOn(client, 'request');
    requestSpy.mockResolvedValueOnce('00'.repeat(
      ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS / 2 + 1,
    ));
    await expect(client.getTransactionHex('ab'.repeat(32))).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );
    await expect(
      client.broadcastTransaction(
        '00'.repeat(ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS / 2 + 1),
      ),
    ).rejects.toThrow('invalid transaction payload');
  });

  it('uses the local txid and rejects a conflicting broadcast response', async () => {
    const client = new FixedCoinElectrumClient();
    vi.spyOn(client, 'request').mockResolvedValue('ab'.repeat(32));

    await expect(client.broadcastTransaction('00', 'ab'.repeat(32))).resolves.toBe(
      'ab'.repeat(32),
    );
    await expect(client.broadcastTransaction('00', 'cd'.repeat(32))).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );
  });

  it('shares one socket handshake across concurrent connect calls', async () => {
    class FakeWebSocket {
      static instances = 0;

      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        FakeWebSocket.instances += 1;
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        const result =
          request.method === 'blockchain.headers.subscribe'
            ? { height: 123 }
            : request.method === 'server.features' ? FEATURES : ['FixedCoin-ElectrumX', '1.4'];
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) });
        });
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', FakeWebSocket);
    const client = new FixedCoinElectrumClient();
    await Promise.all([client.connect(), client.connect(), client.connect(), client.connect()]);

    expect(FakeWebSocket.instances).toBe(1);
    expect(client.connected).toBe(true);
    expect(client.blockHeight).toBe(123);
    client.disconnect();
  });

  describe('negotiated FixedCoin sessions', () => {
    const single = 'blockchain.scripthash.subscribe';
    const many = 'blockchain.fixedcoin.scripthash.subscribe_many';
    const handshake = ['server.version', 'server.features', 'blockchain.headers.subscribe'];

    function setup() {
      vi.useFakeTimers();
      const sockets: Socket[] = [];
      const peer = {
        features: FEATURES as unknown,
        status: null as unknown,
        subscriptionFields: {} as Record<string, unknown>,
        failRead: false,
        openAutomatically: true,
      };
      class Socket {
        onopen?: () => void;
        onclose?: () => void;
        onmessage?: (event: { data: string }) => void;
        methods: string[] = [];
        closed = false;
        constructor() {
          sockets.push(this);
          if (peer.openAutomatically) queueMicrotask(() => this.onopen?.());
        }
        emit(value: unknown) {
          this.onmessage?.({ data: JSON.stringify(value) });
        }
        close() {
          this.closed = true;
          this.onclose?.();
        }
        send(raw: string) {
          const { method, id, params } = JSON.parse(raw) as {
            method: string;
            id: number;
            params: unknown[];
          };
          this.methods.push(method);
          if (peer.failRead && method === 'blockchain.scripthash.get_history') {
            queueMicrotask(() => this.emit({ id, error: { code: 1, message: 'Temporary read failure' } }));
            return;
          }
          const results: Record<string, unknown> = {
            'server.version': ['ElectrumX', '1.4'],
            'server.features': peer.features,
            'blockchain.headers.subscribe': { height: 123 },
            'blockchain.scripthash.get_history': [],
            'blockchain.scripthash.get_balance': { confirmed: 0, unconfirmed: 0 },
            'blockchain.scripthash.listunspent': [],
            'blockchain.transaction.get': params[1] ? { vin: [], vout: [] } : '00',
            [single]: peer.status,
          };
          if (method === many) {
            results[many] = (params[0] as string[]).map(scripthash => ({ scripthash, status: peer.status }));
          }
          const extra = method === single ? peer.subscriptionFields : {};
          queueMicrotask(() => this.emit({ id, result: results[method], ...extra }));
        }
      }
      vi.stubGlobal('WebSocket', Socket);
      const client = new FixedCoinElectrumClient(undefined, { reconnectDelayMs: 1 });
      return { client, sockets, peer };
    }

    it.each([undefined, null, {}, { genesis_hash: '00'.repeat(32) }])(
      'requires the expected genesis before sending any scripthash (%j)',
      async features => {
        const { client, sockets, peer } = setup();
        peer.features = features;
        await expect(client.subscribeAddressStatus(ADDRESS, vi.fn())).rejects.toThrow(
          features === undefined ? 'missing JSON-RPC result' : 'genesis hash',
        );
        expect(sockets[0].methods).toEqual(['server.version', 'server.features']);
        expect(sockets[0].closed).toBe(true);
        expect(client.connected).toBe(false);
        client.disconnect();
      },
    );

    it.each([undefined, true, '20', 19, 21, 20])(
      'groups distinct watches only for an exact advertised limit (%j)',
      async limit => {
        const { client, sockets, peer } = setup();
        peer.features = { ...FEATURES, fixedcoin_scripthash_subscribe_many: limit };
        const listener = vi.fn();
        const [first, other, duplicate] = await Promise.all([
          client.subscribeAddressStatus(ADDRESS, vi.fn()),
          client.subscribeAddressStatus('fix1qw508d6qejxtdg4y5r3zarvary0c5xw7k7dgkay', vi.fn()),
          client.subscribeAddressStatus(ADDRESS.toUpperCase(), listener),
        ]);
        expect(client.groupedSubscriptions).toBe(limit === 20);
        expect(sockets[0].methods).toEqual([...handshake, ...(limit === 20 ? [many] : [single, single])]);
        first.unsubscribe();
        const message = { method: single, params: [addressToElectrumScripthash(ADDRESS), 'aa'.repeat(32)] };
        sockets[0].emit(message);
        expect(listener).toHaveBeenCalledWith('aa'.repeat(32), ADDRESS.toUpperCase());
        duplicate.unsubscribe();
        other.unsubscribe();
        sockets[0].emit(message);
        expect(listener).toHaveBeenCalledTimes(1);
        client.disconnect();
      },
    );

    it.each([undefined, false, 0, '', 'ab', {}])(
      'never treats a missing or invalid single subscription status as empty (%j)',
      async status => {
        const { client, peer, sockets } = setup();
        peer.status = status;
        const listener = vi.fn();
        await expect(client.subscribeAddressStatus(ADDRESS, listener)).rejects.toBeInstanceOf(ElectrumInvalidResponseError);
        sockets[0].emit({ method: single, params: [addressToElectrumScripthash(ADDRESS), null] });
        expect(listener).not.toHaveBeenCalled();
        client.disconnect();
      },
    );

    it.each([{ error: { code: 1, message: 'Rejected' } }, { params: [] }])(
      'rejects a null subscription result with conflicting response fields (%j)',
      async fields => {
        const { client, peer } = setup();
        peer.subscriptionFields = fields;
        await expect(client.subscribeAddressStatus(ADDRESS, vi.fn())).rejects.toBeInstanceOf(ElectrumInvalidResponseError);
        client.disconnect();
      },
    );

    it('shares in-flight reads only when method and parameters agree and never reuses a completed read', async () => {
      const { client, sockets } = setup();
      const txid = 'ab'.repeat(32);
      const read = () => Promise.all([
        client.getAddressHistory(ADDRESS),
        client.getAddressBalance(ADDRESS),
        client.getAddressUtxos(ADDRESS),
        client.getTransactionHex(txid),
        client.getVerboseTransaction(txid),
      ]);
      await Promise.all([read(), read(), read()]);
      const calls = [
        'blockchain.scripthash.get_history',
        'blockchain.scripthash.get_balance',
        'blockchain.scripthash.listunspent',
        'blockchain.transaction.get',
        'blockchain.transaction.get',
      ];
      expect(sockets[0].methods).toEqual([...handshake, ...calls]);
      await read();
      expect(sockets[0].methods).toEqual([...handshake, ...calls, ...calls]);
      client.disconnect();
    });

    it('cancels every handshake waiter on lock and ignores late socket events', async () => {
      const { client, peer, sockets } = setup();
      peer.openAutomatically = false;
      const reason = new Error('Locked');
      const requests = Promise.allSettled([client.connect(), client.getAddressHistory(ADDRESS)]);
      client.disconnect(reason);
      expect(sockets[0].closed).toBe(true);
      expect(await requests).toEqual(Array(2).fill({ status: 'rejected', reason }));
      peer.openAutomatically = true;
      await client.connect();
      sockets[0].onopen?.();
      sockets[0].emit({ method: 'blockchain.headers.subscribe', params: [{ height: 1 }] });
      expect(client.blockHeight).toBe(123);
      expect(sockets[0].methods).toEqual([]);
      expect(sockets[1].methods).toEqual(handshake);
      client.disconnect();
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cancels delayed read retries when locked and never replays them on a new socket', async () => {
      const { client, peer, sockets } = setup();
      peer.failRead = true;
      const read = client.getAddressHistory(ADDRESS);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets[0].methods.at(-1)).toBe('blockchain.scripthash.get_history');
      expect(vi.getTimerCount()).toBe(1);
      const reason = new Error('Locked');
      client.disconnect(reason);
      await expect(read).rejects.toBe(reason);
      expect(vi.getTimerCount()).toBe(0);
      await client.connect();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets[1].methods).toEqual(handshake);
      client.disconnect();
    });

    it('closes an automatic reconnect in progress without scheduling another after lock', async () => {
      const { client, peer, sockets } = setup();
      const changes = vi.fn();
      client.subscribeConnectionState(changes);
      await client.connect();
      peer.openAutomatically = false;
      sockets[0].close();
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
      client.disconnect();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets[1].closed).toBe(true);
      expect(sockets).toHaveLength(2);
      expect(changes.mock.calls.map(([state]) => state.connected)).toEqual([true, false]);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('keeps automatic recovery after a manual reconnect fails', async () => {
      const { client, sockets, peer } = setup();
      const changes = vi.fn();
      client.subscribeConnectionState(changes);
      await client.connect();
      sockets[0].close();
      peer.features = {};
      await expect(client.connect()).rejects.toThrow('genesis hash');
      peer.features = FEATURES;
      await vi.advanceTimersByTimeAsync(10);
      expect(sockets).toHaveLength(3);
      expect(client.connected).toBe(true);
      expect(changes).toHaveBeenLastCalledWith(expect.objectContaining({ reconnected: true }));
      client.disconnect();
    });
  });

  it('rotates to the secondary server after a persistently failing primary read', async () => {
    class FailingPrimaryWebSocket {
      static urls: string[] = [];

      readonly url: string;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        FailingPrimaryWebSocket.urls.push(url);
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        const primary = this.url.includes('primary.invalid');
        const response =
          request.method === 'server.version'
            ? { id: request.id, result: ['FixedCoin-ElectrumX', '1.4'] }
            : request.method === 'blockchain.headers.subscribe'
              ? { id: request.id, result: { height: 123 } }
              : request.method === 'server.features'
                ? { id: request.id, result: FEATURES }
                : primary
                  ? { id: request.id, error: { code: -32_000, message: 'primary read failed' } }
                  : { id: request.id, result: ['secondary-result'] };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(response) }));
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', FailingPrimaryWebSocket);
    const client = new FixedCoinElectrumClient([
      { host: 'primary.invalid', port: 50004, protocol: 'wss', priority: 1 },
      { host: 'secondary.invalid', port: 50004, protocol: 'wss', priority: 2 },
    ]);
    await client.connect();

    await expect(client.request('wallet.read')).rejects.toThrow('primary read failed');
    await expect(client.request('wallet.read')).resolves.toEqual(['secondary-result']);
    expect(FailingPrimaryWebSocket.urls).toEqual([
      'wss://primary.invalid:50004',
      'wss://secondary.invalid:50004',
    ]);
    client.disconnect();
  });

  it('restores address subscriptions after an unexpected reconnect', async () => {
    vi.useFakeTimers();

    class ReconnectingWebSocket {
      static instances: ReconnectingWebSocket[] = [];

      readonly generation: number;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        this.generation = ReconnectingWebSocket.instances.length + 1;
        ReconnectingWebSocket.instances.push(this);
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        const result =
          request.method === 'server.version'
            ? ['FixedCoin-ElectrumX', '1.4']
            : request.method === 'blockchain.headers.subscribe'
              ? { height: 123, hex: 'aa' }
              : request.method === 'blockchain.scripthash.subscribe'
                ? this.generation.toString(16).padStart(64, '0')
                : FEATURES;
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) }),
        );
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', ReconnectingWebSocket);
    const client = new FixedCoinElectrumClient(
      [{ host: 'reconnect.invalid', port: 50004, protocol: 'wss', priority: 1 }],
      { reconnectDelayMs: 1 },
    );
    const connectionStates: boolean[] = [];
    client.subscribeConnectionState((state) => connectionStates.push(state.connected));
    await client.connect();
    const replayedStatuses: (string | null)[] = [];
    const subscription = await client.subscribeAddressStatus(ADDRESS, (status) =>
      replayedStatuses.push(status),
    );

    ReconnectingWebSocket.instances[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(1);

    expect(ReconnectingWebSocket.instances).toHaveLength(2);
    expect(replayedStatuses).toEqual(['2'.padStart(64, '0')]);
    expect(connectionStates).toEqual([true, false, true]);
    subscription.unsubscribe();
    client.disconnect();
  });

  it('limits global RPC concurrency and starts timeouts only after dispatch', async () => {
    vi.useFakeTimers();

    class DelayedFakeWebSocket {
      static inFlight = 0;
      static peakInFlight = 0;

      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        DelayedFakeWebSocket.inFlight += 1;
        DelayedFakeWebSocket.peakInFlight = Math.max(
          DelayedFakeWebSocket.peakInFlight,
          DelayedFakeWebSocket.inFlight,
        );
        const result =
          request.method === 'blockchain.headers.subscribe'
            ? { height: 123 }
            : request.method === 'server.version'
              ? ['FixedCoin-ElectrumX', '1.4']
              : request.method === 'server.features' ? FEATURES : [];
        setTimeout(() => {
          DelayedFakeWebSocket.inFlight -= 1;
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) });
        }, 8);
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', DelayedFakeWebSocket);
    const client = new FixedCoinElectrumClient(
      [{ host: 'benchmark.invalid', port: 50004, protocol: 'wss', priority: 1 }],
      { timeoutMs: 20, maxConcurrentRequests: 2 },
    );
    const connection = client.connect();
    await vi.runAllTimersAsync();
    await connection;
    client.resetRequestMetrics();

    const reads = Promise.all(
      Array.from({ length: 8 }, () => client.request('benchmark.read')),
    );
    await vi.runAllTimersAsync();
    await reads;

    expect(DelayedFakeWebSocket.peakInFlight).toBe(2);
    expect(client.getRequestMetrics()).toMatchObject({
      totalRequests: 8,
      successfulRequests: 8,
      failedRequests: 0,
      peakInFlight: 2,
      maxQueueDepth: 6,
    });
    client.disconnect();
  });

  it('rejects an empty server set and invalid concurrency', () => {
    expect(() => new FixedCoinElectrumClient([])).toThrow('At least one');
    expect(
      () => new FixedCoinElectrumClient(FIX_ELECTRUM_SERVERS, { maxConcurrentRequests: 0 }),
    ).toThrow('positive integer');
  });
});
