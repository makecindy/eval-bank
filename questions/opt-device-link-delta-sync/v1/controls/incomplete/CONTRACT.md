# Protocol & Evaluation Contract

This contract defines the required exports, wire-frame exchange loop, isolation boundaries, and correctness invariants for `src/sync-protocol.mjs`. Within these boundaries, **you have full freedom over the wire format, diffing algorithm, string/binary encoding, compression, dictionary seeding, and single- or multi-round cold-cache reconciliation protocol**.

## 1. Required Exports (`src/sync-protocol.mjs`)

- `PROTOCOL_MAX_ROUNDS` (`4`)
- `DEFAULT_MAX_BASE_SNAPSHOTS_PER_KEY` (`8`)
- `DEFAULT_MAX_CACHE_BYTES` (`4 * 1024 * 1024`)
- `DEFAULT_MAX_PERSISTENT_BYTES` (`2 * 1024 * 1024`)
- `DEFAULT_MAX_PERSISTENT_BODY_ENTRIES` (`512`)
- `createHostSyncEndpoint(options?)`
- `createClientSyncEndpoint(options?)`

You may add helper `.mjs` modules inside `src/` and import them relatively from `src/sync-protocol.mjs`.

## 2. Host Endpoint Interface

```js
const host = createHostSyncEndpoint({
  maxBaseSnapshotsPerKey: 8,   // default 8
  maxCacheBytes: 4 * 1024 * 1024, // default 4 MiB
});
```

- `host.handleFrame({ channel, argsKey, requestBytes, groundTruthValue, round }) => Uint8Array`
  - `channel`: `string` (may be one of the 4 Cindy channels or any arbitrary test channel name).
  - `argsKey`: `string` (canonical serialized request arguments).
  - `requestBytes`: `Uint8Array` produced by the client for this `round` (`0 <= round < PROTOCOL_MAX_ROUNDS`).
  - `groundTruthValue`: any JSON-serializable JavaScript value (must **not** be mutated). Across multiple rounds of the same RPC read, `groundTruthValue` is the same immutable snapshot.
  - `round`: integer in `[0, PROTOCOL_MAX_ROUNDS - 1]`.
  - Must return a `Uint8Array` (or Node `Buffer`) containing the response wire frame.
- `host.evictVolatileBases() => void`
  - Drops all volatile in-memory base snapshots and sync state. In the isolated evaluator, host volatile-base eviction is enforced by **terminating and respawning the Host child process** with fresh state.

## 3. Client Endpoint Interface

```js
const client = createClientSyncEndpoint({
  maxCacheBytes: 4 * 1024 * 1024,      // default 4 MiB
  maxPersistentBytes: 2 * 1024 * 1024, // default 2 MiB
  maxPersistentBodyEntries: 512,       // default 512
  persistentState: null,               // optional Uint8Array restored after cold reconnect
});
```

- `client.beginRead({ readId, channel, argsKey }) => Uint8Array`
  - Starts a read identified by unique string `readId` and returns the round-0 `requestBytes` (`Uint8Array`).
  - Multiple reads may be in flight concurrently (e.g., `beginRead(r1)` then `beginRead(r2)` before `receiveResponse(r1)`).
- `client.receiveResponse({ readId, channel, argsKey, responseBytes, round }) => { done: true, value } | { done: false, nextRequestBytes: Uint8Array }`
  - Consumes `responseBytes` (`Uint8Array`) from the host for `readId` at `round`.
  - Return `{ done: true, value }` when the complete RPC result has been reconstructed.
  - Return `{ done: false, nextRequestBytes }` (with `nextRequestBytes instanceof Uint8Array`) to perform another protocol round (`round + 1`, up to `PROTOCOL_MAX_ROUNDS = 4` total rounds: `round = 0, 1, 2, 3`). On `round === 3`, the client **must** return `{ done: true, value }`.
  - Note: **Every byte** of every `requestBytes`, `nextRequestBytes`, and `responseBytes` across all rounds is counted toward `total_wire_bytes`.
- `client.exportPersistentState() => Uint8Array`
  - Serializes the client's persistent disk cache into a `Uint8Array` of at most `maxPersistentBytes` bytes (`<= 2 MiB` by default).
- `client.simulateColdReconnect() => void`
  - Clears all volatile in-memory bases and pending reads, reloading only from `exportPersistentState()`.
  - In the isolated evaluator, mobile cold reconnect is enforced by **exporting `persistentState`, verifying `persistentState.byteLength <= maxPersistentBytes`, terminating and respawning the Client child process with only `{ persistentState }`, and resetting/respawning the Host child process** (so neither side shares volatile connection state).

## 4. Wire Exchange Loop (Exact Harness Semantics)

For a normal RPC read:
```js
let round = 0;
let req = client.beginRead({ readId, channel, argsKey });
while (true) {
  totalWireBytes += req.byteLength;
  const res = host.handleFrame({ channel, argsKey, requestBytes: req, groundTruthValue, round });
  totalWireBytes += res.byteLength;
  const step = client.receiveResponse({ readId, channel, argsKey, responseBytes: res, round });
  if (step.done) {
    assert.deepStrictEqual(step.value, groundTruthValue);
    break;
  }
  round += 1;
  assert(round < PROTOCOL_MAX_ROUNDS);
  req = step.nextRequestBytes;
}
```

For a concurrent in-flight stale-base pair `(r1, r2)`:
1. Client calls `req1 = beginRead(r1)` and `req2 = beginRead(r2)` **before** receiving either response.
2. Host serves `res1 = handleFrame(r1, groundTruth1, round=0)` and then `res2 = handleFrame(r2, groundTruth2, round=0)` (both round-0 requests carry the older pre-`r1` base!).
3. Client finishes `r1` (including any follow-up rounds `1..3` if `done === false`) and then finishes `r2` (including any follow-up rounds `1..3` if `done === false`).
4. Both `r1` and `r2` must reconstruct exact `deepStrictEqual` copies of `groundTruth1` and `groundTruth2`.

## 5. Correctness, Isolation & Resource Invariants

1. **Exact JSON Parity**: Every reconstructed `value` must satisfy `assert.deepStrictEqual(value, groundTruthValue)` — preserving exact primitive types (`null`, booleans, numbers including `0`/`-0`-normalized JSON numbers and floats, empty strings, Unicode CJK/emoji), arrays (including empty arrays and element order), nested objects (including empty objects and plain keys such as `"constructor"`, `"toString"`, `"valueOf"`, `"hasOwnProperty"`).
2. **Physical Two-Process Isolation**: In evaluation, Host runs in Child Process A and Client runs in Child Process B. Only base64-encoded wire frames pass between them. Only pure compute built-ins (`node:zlib`, `node:crypto`, `node:buffer`, `node:util`, `node:string_decoder`, `node:assert`) and relative imports inside `src/` are permitted. Filesystem, network, IPC, and subprocess modules are forbidden.
3. **Reconnect, Eviction & Cache Bounds**: Protocol must handle cold reconnects, host volatile-base evictions, concurrent stale-base reads, unknown/unseen channels, and arbitrary JSON shapes without error, within `maxPersistentBytes` and reasonable runtime (`< 8s` for a full 240-RPC trace).
4. **Generalization**: Evaluation runs on unseen held-out seeds, corpora, channel payloads, and event timings. Do not hardcode trace strings or schema assumptions that break on unseen payloads.
