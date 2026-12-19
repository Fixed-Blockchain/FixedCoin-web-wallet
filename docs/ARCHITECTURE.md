# Architecture

## Runtime boundaries

The React interface owns transient view state only. A dedicated Web Worker owns wallet sessions and calls the Rust/WASM cryptographic core for mnemonic generation, key derivation, address derivation, and PSBT signing. Electrum clients run outside the Worker and receive public addresses and signed transactions, never wallet secrets.

No backend account, application database, or wallet storage service is required.

## Wallet sources

The wallet supports three sources:

1. BIP39 HD wallets with 12-word or 24-word recovery phrases.
2. Deterministic email wallets derived locally from an exact email and password pair.
3. A single WIF or hexadecimal private key.

HD wallets cover accounts 0 and 1, external and internal branches, and BIP44, BIP49, BIP84, and BIP86 address families. Single-key wallets cover Legacy, P2SH, and Bech32 addresses for the same scalar.

## Synchronization

### Transparent address discovery

The client negotiates Electrum 1.4 and checks the FixedCoin genesis hash in `server.features` before subscribing to headers or disclosing any scripthash. It negotiates [grouped subscriptions](ELECTRUMX-SUBSCRIBE-MANY.md) independently on each connection. A standard server receives one subscription per address.

The scanner subscribes before reading history or balance. A valid, explicit `null` in the initial response for a previously unused address skips `get_history`, `get_balance` and `listunspent` only when no notification has intervened. A notification arriving before the reply forces a read. A later `null` notification triggers renewal of the watch. Missing or invalid responses and transport failures fail the scan. The first balance is published only after all required sequences complete successfully.

HD discovery covers all 16 combinations of BIP44, BIP49, BIP84 and BIP86, accounts 0 and 1, and external and internal branches. Each branch covers issued addresses and requires 20 consecutive unused addresses after the last use in the automatic window. An address with history and a zero balance counts as used. Sparse manual recovery ranges remain watched independently. A first payment at a recovered index beyond the gap updates that address directly. Single-key scans apply the same subscription and validation rules to the existing address families.

Previously used addresses still require reconciliation. The scanner shares transaction reads within a scan and checks balances against UTXOs. A mismatch allows three retries after 250, 1,000 and 5,000 ms. Persistent inconsistency prevents publication of a fresh snapshot.

### Keeping a session current

- The transport shares concurrent subscriptions by scripthash and concurrent reads by method and parameters. Broadcasts are never deduplicated as reads. Watches and pending work live only in memory and are discarded on session close.
- The controller collects idle notifications for 25 ms. During a scan or broadcast, the dirty queue merges affected addresses for one follow-up operation. It retains explicit targets even if gap discovery is also requested.
- A normal block advances the displayed height and targets pending transactions and immature rewards. Confirmation and replacement tracking continue without a full HD scan. A newly used address triggers discovery only on branches that need it.
- A disconnect invalidates in-flight work and marks the last snapshot stale. Reconnection renegotiates capabilities, restores subscriptions and checks previously discovered addresses, including manual ranges, before returning to fresh state. A lower tip or a changed header at the same height triggers reconciliation.

### Empty HD wallet benchmark

The [local benchmark](../scripts/benchmark-sync.mjs) exercises the real controller, transport, scanner and WASM derivation with a synthetic empty wallet and an in-process WebSocket simulator. It checks 320 distinct watches, 16 complete branches, the exact method counts and the grouped concurrency limit. No address is sent over the network.

| Mode | Address RPCs | Sent (B) | Received (B) | Total (B) | Peak in flight | Median time (ms) | Median retained JS heap delta (B) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Before (`fd0b0df`) | 960 | 142,296 | 46,296 | 188,592 | 6 | 2,335 | +409,792 |
| Individual subscriptions | 320 | 46,938 | 12,698 | 59,636 | 6 | 1,071 | +446,928 |
| Groups of 20 | 16 | 22,970 | 31,290 | 54,260 | 2 | 402 | +429,632 |

These are local measurements with Node 24.14.0, a 5 ms reply timer, one warm-up and five runs per mode. Time includes address derivation after connection through the first fresh snapshot. Bytes count UTF-8 JSON requests and replies excluding negotiation, header subscription, WebSocket framing and TLS. Heap deltas compare forced collections before and after each sync. They exclude native and WASM memory and do not measure peak usage. Session watches cost some retained heap. Timing and heap usage vary by host. Grouped results require the proposed server extension.

To reproduce from the repository root with dependencies installed, prepare a clean baseline directory under the ignored `work` folder and run each mode in a separate process.

```sh
npm run crypto:build
mkdir -p work/sync-benchmark/before
git archive -o work/sync-benchmark/before.tar fd0b0df -- src package.json tsconfig.json
tar -xf work/sync-benchmark/before.tar -C work/sync-benchmark/before
node --experimental-transform-types --expose-gc scripts/benchmark-sync.mjs baseline
node --experimental-transform-types --expose-gc scripts/benchmark-sync.mjs standard
node --experimental-transform-types --expose-gc scripts/benchmark-sync.mjs grouped
```

### UTXO details

The My UTXOs tab uses the synchronized wallet snapshot, including pending outputs and immature mining rewards. Confirmations follow the existing block subscription. Confirmed dates are block timestamps, not exact payment arrival times; pending dates indicate when this browser session first observed the transaction. Dates use the browser's time zone, and missing dates are shown as unavailable.

Block headers are fetched with bounded concurrency and cached only in memory, shared across outputs from the same block. Pagination displays five outputs per page. Changing pages or interface language does not request another wallet scan.

## Transactions

Preview, signing, and broadcast are separate steps. The signer receives the exact owner and derivation metadata for each selected UTXO. The transaction ID returned by Electrum must match the locally calculated transaction ID.

Ordinary payments compare the default funding selection, its largest-first fallback, and each individually sufficient UTXO. The baseline is the lowest estimated total miner fee (including discarded dust), with ties resolved by input count and total input value. A more proportionate selection may cost up to 25% extra, rounded down and capped at 1,000 satoshis (0.00001 FIX). This budget is fixed against the cheapest quote, never increased as candidates are considered. Eligible alternatives cannot increase input count or total input value relative to the baseline; they are ranked by input count, then total input value, then fee. This favors a smaller sufficient UTXO across address families when the additional cost is small, without blindly accumulating small outputs or paying excessive fees.

Script-specific input and change costs are calculated by the transaction library. The search is bounded, not an exhaustive subset optimizer or a reproduction of Bitcoin Core coin selection. Preview and signing use the same deterministic policy and display the full selected fee, with no additional network requests. Pending and immature outputs remain ineligible; MAX and consolidation retain their existing funding strategy, and RBF retains the original inputs.

Accepted broadcasts are projected into the in-memory snapshot immediately and reconciled with Electrum. RBF cancellation tracks both competing transactions: the dialog confirms the replacement when it wins, or reports failure and links to the original transaction when the original confirms first.

### Automatic change

Payment change uses the highest-priority supported recipient address family: Taproot, Bech32, P2SH, then Legacy. Mixed-recipient payments use the first matching family in that order, restricted to the families the wallet can sign. The choice depends on recipient types, not the types of the spent inputs.

HD wallets derive a fresh internal change address in the selected account. Single-key wallets use the matching address of the imported key and exclude Taproot. The choice is included in fee estimation and the unsigned preview and remains unchanged when signing.

Consolidation and RBF cancellation have no external recipients to match: these self-transfers retain internal Taproot returns for HD wallets and Bech32 returns for single-key wallets. Receiving addresses are unchanged.

## Build output

The build produces a standalone Node.js server, immutable static assets, a Rust/WASM module, and an artifact checksum manifest. Runtime responses apply restrictive security headers and disable application caching.
