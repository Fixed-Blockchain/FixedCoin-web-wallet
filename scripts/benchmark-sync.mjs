// Node 24: node --experimental-transform-types --expose-gc scripts/benchmark-sync.mjs standard
// Run each mode in its own process. For "baseline", unpack fd0b0df's src into
// work/sync-benchmark/before/src. All modes use the same local wallet WASM.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';

const mode = process.argv[2];
assert.ok(['baseline', 'standard', 'grouped'].includes(mode));
assert.ok(globalThis.gc, 'Use --expose-gc to measure retained JS heap');
const source =
  mode === 'baseline' ? '../work/sync-benchmark/before/src/' : '../src/';
const base = new URL(source, import.meta.url);
// The wallet uses extensionless relative TypeScript imports.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    const local =
      context.parentURL?.startsWith(base.href) && specifier.startsWith('.');
    return next(
      local && !specifier.endsWith('.ts') ? specifier + '.ts' : specifier,
      context,
    );
  },
});
const { FixedCoinElectrumClient } = await import(
  new URL('network/electrum.ts', base)
);
const { WalletNetworkController } = await import(
  new URL('services/walletNetworkController.ts', base)
);
const { instantiateFixedCoinWasmCrypto } = await import(
  new URL('crypto/wasmAbi.ts', base)
);
hooks.deregister();
const wasm = await instantiateFixedCoinWasmCrypto(
  await readFile(
    new URL('../public/wasm/fixedcoin_wallet_crypto_web.wasm', import.meta.url),
  ),
);
const mnemonic = entropyToMnemonic(new Uint8Array(16), wordlist);
const latencyMs = 5;
const grouped = 'blockchain.fixedcoin.scripthash.subscribe_many';
const single = 'blockchain.scripthash.subscribe';
const retainedBytes = () => {
  globalThis.gc();
  return process.memoryUsage().heapUsed;
};

async function measure() {
  let tx = 0,
    rx = 0,
    active = 0,
    peak = 0;
  const methods = {};
  const watched = new Set();
  const replies = {
    'server.version': ['FixedCoin-ElectrumX', '1.4'],
    'server.features': {
      genesis_hash:
        '000008e19a0f9124269e897bdcff8ef981fa2d563431df80ca27bc4a1373efd6',
      ...(mode === 'grouped'
        ? { fixedcoin_scripthash_subscribe_many: 20 }
        : {}),
    },
    'blockchain.headers.subscribe': { height: 100 },
    'blockchain.scripthash.get_history': [],
    'blockchain.scripthash.get_balance': { confirmed: 0, unconfirmed: 0 },
    'blockchain.scripthash.listunspent': [],
    [single]: null,
  };
  globalThis.WebSocket = class {
    constructor() {
      queueMicrotask(() => this.onopen());
    }
    close() {
      this.onclose?.();
    }
    send(raw) {
      const { id, method, params } = JSON.parse(raw);
      assert.ok(method === grouped || Object.hasOwn(replies, method));
      const result =
        method === grouped
          ? params[0].map((scripthash) => ({ scripthash, status: null }))
          : replies[method];
      const data = JSON.stringify({ jsonrpc: '2.0', id, result });
      if (
        method.startsWith('server.') ||
        method === 'blockchain.headers.subscribe'
      ) {
        queueMicrotask(() => this.onmessage({ data }));
        return;
      }
      if (method === single) watched.add(params[0]);
      if (method === grouped) {
        assert.equal(params[0].length, 20);
        for (const hash of params[0]) watched.add(hash);
      }
      methods[method] = (methods[method] ?? 0) + 1;
      tx += Buffer.byteLength(raw);
      rx += Buffer.byteLength(data);
      peak = Math.max(peak, ++active);
      setTimeout(() => {
        --active;
        this.onmessage({ data });
      }, latencyMs);
    }
  };
  const client = new FixedCoinElectrumClient([
    { host: 'benchmark.invalid', port: 50004, protocol: 'wss', priority: 1 },
  ]);
  const controller = new WalletNetworkController(() => client);
  try {
    await client.connect();
    const before = retainedBytes();
    const start = performance.now();
    const state = await controller.start({
      wallet: {
        sessionId: 'benchmark',
        source: 'bip39-hd',
        hd: true,
        primaryAddresses: [],
      },
      deriveAddresses: async (_, requests) =>
        wasm.invoke('deriveAddresses', { mnemonic, requests }),
    });
    const ms = performance.now() - start;
    assert.equal(state.record?.status, 'fresh');
    const { addresses, coverage, usedAddresses } = state.record.snapshot;
    assert.equal(addresses.length, 320);
    assert.equal(usedAddresses.length, 0);
    assert.equal(coverage.length, 16);
    assert.ok(
      coverage.every((item) => item.complete && item.trailingUnused === 20),
    );
    assert.equal(watched.size, 320);
    watched.clear();
    const calls = Object.values(methods).reduce((a, b) => a + b, 0);
    assert.deepEqual(
      methods,
      {
        baseline: {
          'blockchain.scripthash.get_history': 320,
          'blockchain.scripthash.get_balance': 320,
          [single]: 320,
        },
        standard: { [single]: 320 },
        grouped: { [grouped]: 16 },
      }[mode],
    );
    if (mode === 'grouped') assert.ok(peak <= 2);
    return {
      methods,
      calls,
      tx,
      rx,
      bytes: tx + rx,
      peak,
      ms,
      heapBytes: retainedBytes() - before,
    };
  } finally {
    controller.close();
  }
}

await measure(); // warm up JIT and WASM
const samples = [];
for (let run = 0; run < 5; run++) samples.push(await measure());
const median = (key) =>
  samples.map((result) => result[key]).sort((a, b) => a - b)[2];
const { ms: _ms, heapBytes: _heap, ...metrics } = samples[0];
console.log(
  JSON.stringify(
    {
      node: process.version,
      mode,
      latencyMs,
      ...metrics,
      medianMs: median('ms'),
      medianHeapBytes: median('heapBytes'),
      samples: samples.map((sample) => [sample.ms, sample.heapBytes]),
    },
    null,
    2,
  ),
);
