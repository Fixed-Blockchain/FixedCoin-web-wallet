# FixedCoin ElectrumX grouped subscriptions

Proposed optional extension for Electrum protocol 1.4. The wallet supports it on the client side. The server must opt in on each new connection.

## Negotiation

After `server.version`, keep the standard `server.features` response and add the numeric field below only when the method is available. The relevant fields on FixedCoin mainnet are

```json
{
  "genesis_hash": "000008e19a0f9124269e897bdcff8ef981fa2d563431df80ca27bc4a1373efd6",
  "fixedcoin_scripthash_subscribe_many": 20
}
```

The client rejects a missing or different genesis hash. With a valid genesis, any value other than the number `20`, including an absent field, selects individual `blockchain.scripthash.subscribe` calls.

## Request

Implement `blockchain.fixedcoin.scripthash.subscribe_many` as one JSON-RPC call with one positional parameter, an array of 1–20 distinct lowercase 64-digit Electrum scripthashes. Use the same reversed SHA-256 script hash encoding as individual subscriptions. The client sends at most two grouped requests concurrently per connection and uses the individual method for a single hash.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "blockchain.fixedcoin.scripthash.subscribe_many",
  "params": [[
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  ]]
}
```

## Response and lifetime

Validate the entire request before installing watches. Enforce the usual per-hash resource limits and costs. Install all subscriptions on the requesting connection before reporting success. Repeated subscriptions to the same hash on that connection must be idempotent and return the current status. Release watches when the connection ends.

Return exactly one row per input hash in request order. Each row must echo the input hash and include the same status as an individual subscription. An explicit JSON `null` means no confirmed or mempool history. A used address, even one with a zero balance, returns its 64-digit hexadecimal Electrum status. These examples use synthetic hashes.

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "result": [
    { "scripthash": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "status": null },
    { "scripthash": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", "status": "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" }
  ]
}
```

Continue sending [standard individual notifications](https://electrumx.readthedocs.io/en/latest/protocol-methods.html#blockchain-scripthash-subscribe) for mempool and chain changes. A payment arriving during registration must appear in the initial response or trigger a notification, even if the notification precedes the response. Multiple registrations must not multiply notifications.

```json
{
  "jsonrpc": "2.0",
  "method": "blockchain.scripthash.subscribe",
  "params": [
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
  ]
}
```

## Errors and acceptance checks

- Return `-32602` for invalid parameters, including duplicates, malformed hashes and invalid counts. Reject the whole request on lookup or registration failure. Never substitute `null` for an error or omit a row.
- Return `-32601` if the method is unavailable. The wallet then disables grouping for this connection and retries individually. Invalid statuses and missing, repeated or reordered rows fail synchronization. Other errors and timeouts must resolve successfully within the retry policy or the scan fails. A reconnect always renegotiates.
- Check that an empty 320-address wallet creates 320 live watches through 16 calls, with no history, balance or UTXO reads. Check standalone subscriptions on the same connection as grouped subscriptions.
- Exercise a spent address, a first payment during subscription, a replacement, a confirmation, a reorganization and a payment while disconnected. After reconnection, the first status must reflect the current chain and mempool.
