# Multi-Model Transactions

Single-model mutations in DynamoBao already use DynamoDB transactions internally when updating unique constraints, but any operation that must update two or more records atomically needs `transact([...ops])`.

Typical examples include:

- Incrementing a bounded counter on a parent record while creating a child row (for example, enforcing a sharing limit).
- Transferring ownership or custody between two records.
- Adding or removing membership rows alongside parent metadata updates.
- Gating a write on the state of another record without modifying it (`conditionCheckOp`).

## Quick Example

```javascript
const { transact } = require("dynamo-bao");
const { TransactionCanceledError } = require("dynamo-bao").exceptions;

try {
  const [, permission] = await transact([
    Document.updateOp(
      docId,
      { directShareCount: "+1" },
      { condition: { directShareCount: { $lt: 1000 } } },
    ),
    DocumentPermission.createOp({
      docId,
      userId,
      role: "editor",
    }),
  ]);

  console.log("Created permission:", permission.getPrimaryId());
} catch (error) {
  if (error instanceof TransactionCanceledError) {
    console.log("Failed op:", error.opIndex, error.code, error.item);
  }
  throw error;
}
```

Both operations either commit together or neither takes effect. If `directShareCount` is already `1000`, `DocumentPermission` is not created; if the permission already exists, `directShareCount` is not incremented.

## Operation Builders

Every `BaoModel` provides four static op builders. Each returns a lightweight, deferred operation descriptor that captures the model and active tenant context; `transact()` prepares all operations in parallel and sends one `TransactWriteItems` request.

### `Model.createOp(data, options?)`

Creates a new item, always guarded with `attribute_not_exists` on the primary key so it cannot overwrite an existing item. Produces the same generated fields (`UlidField` auto-assign, `CreateDateField`, `ModifiedDateField`, `VersionField`), GSI keys, iteration keys, `_searchText`, tenant key prefixes, and unique-constraint `Put` items as `Model.create()`.

```javascript
User.createOp(
  { name: "Alice", email: "alice@example.com" },
  { condition: { email: { $exists: false } } }, // optional extra condition
);
```

### `Model.updateOp(primaryId, changes, options?)`

Updates an existing item. Accepts the same `options` as `Model.update()` (`condition`, `forceReindex`, `quiet`) and supports atomic `CounterField` deltas (`"+1"`, `"-1"`), `StringSetField` diffs, GSI updates, unique-constraint swaps, `VersionField` regeneration, and `ModifiedDateField` timestamps.

```javascript
Document.updateOp(
  docId,
  { directShareCount: "+1" },
  {
    condition: {
      $or: [
        { directShareCount: { $exists: false } },
        { directShareCount: { $lt: 1000 } },
      ],
    },
    quiet: true,
  },
);
```

When an update skips a pre-read, DynamoBao automatically adds an `attribute_exists` guard so a missing row cancels the transaction instead of upserting a partial item.

#### Quiet updates (`quiet: true`)

Pass `quiet: true` on `Model.updateOp()` or single-item `Model.update()` when updating bookkeeping attributes (such as counters or flags) without treating the parent record itself as modified:

- **Writes only the named attributes**: skips `updateBeforeSave` field stamps (`ModifiedDateField`, `VersionField`, etc.) and `_iter_*` rewrites, keeping the `UpdateExpression` minimal and avoiding GSI pre-reads triggered by `modifiedAt`.
- **Skips hooks**: does not run `beforeSave` or `afterSave` (and does not perform an `afterSave` read-back) for that op. Other ops in the same transaction still run their hooks as usual.
- **Preserves safety guards and cache invalidation**: `condition`, the `attribute_exists` guard on missing items, and request batch context cache eviction all behave identically to normal updates.
- **Plain writable attributes only**: throws `ValidationError` before sending if any named field is a primary key, index key, unique-constraint field, search-text source, server-generated (`VersionField`), immutable (`CreateDateField`), unknown, empty, or combined with `forceReindex: true`. Also refused on `create`, `createOp`, and `save`.

### `Model.deleteOp(primaryId, options?)`

Deletes an existing item (and any unique-constraint items it owns). Accepts the same `options` as `Model.delete()` (`condition`).

```javascript
DocumentPermission.deleteOp(
  { docId, userId },
  { condition: { role: "viewer" } },
);
```

### `Model.conditionCheckOp(primaryId, condition)`

Asserts a condition on an existing item without modifying it (a DynamoDB `ConditionCheck`). Uses the same condition grammar as `update()` and `delete()`. `condition` must be a non-empty object.

```javascript
Document.conditionCheckOp(docId, { status: "active" });
```

## Return Values

`await transact(ops)` returns an array aligned by index with `ops`:

| Operation | Return entry |
|---|---|
| `createOp` | Hydrated `BaoModel` instance |
| `updateOp` | Hydrated `BaoModel` instance when known (pre-read pure `SET`/`REMOVE`, or when an `afterSave` hook triggered read-back), otherwise `{ primaryId }` |
| `deleteOp` | Deleted `BaoModel` instance if pre-read (e.g. unique constraints), otherwise `{ primaryId }` |
| `conditionCheckOp` | `null` |

## Options and Retries

```javascript
await transact(ops, {
  clientRequestToken: "optional-1-to-36-char-token",
  maxAttempts: 3,   // default: 3 total attempts on TransactionConflict
  baseDelayMs: 25,  // default: 25ms base for jittered exponential backoff
});
```

- **`clientRequestToken`**: Optional idempotency token (1–36 characters). Defaults to a generated ULID. The same token and frozen `TransactItems` payload are reused across retries so retries cannot apply the transaction twice or fail with `IdempotentParameterMismatchException`.
- **`TransactionConflict` retries**: Concurrent transactions touching the same item can cancel with `TransactionConflict`. When every non-`None` cancellation reason is `TransactionConflict`, `transact()` retries with jittered exponential backoff up to `maxAttempts`.
- **Condition failures are never retried**: `ConditionalCheckFailed` (including mixed responses containing both `TransactionConflict` and `ConditionalCheckFailed`) throws immediately.

## Error Handling (`TransactionCanceledError`)

When DynamoDB cancels a transaction (or conflict retries are exhausted), `transact()` throws `TransactionCanceledError` (exported on `exceptions` from `dynamo-bao`).

DynamoBao maps DynamoDB's flat `CancellationReasons` array back to your logical op indexes, even when earlier ops expanded into multiple items for unique constraints:

```javascript
const { TransactionCanceledError } = require("dynamo-bao").exceptions;

try {
  await transact([
    User.createOp({ email: "alice@example.com", name: "Alice" }), // 2 DynamoDB items
    Document.updateOp(docId, { directShareCount: "+1" }, {
      condition: { directShareCount: { $lt: 1000 } },
    }),                                                            // 1 DynamoDB item
  ]);
} catch (error) {
  if (error instanceof TransactionCanceledError) {
    error.opIndex;             // 0 or 1 (logical index in ops[])
    error.code;                // e.g. "ConditionalCheckFailed" or "TransactionConflict"
    error.item;                // unmarshalled existing item from ReturnValuesOnConditionCheckFailure (if present)
    error.failures;            // all non-None failures: [{ opIndex, itemIndex, model, primaryId, operation, role, constraintField, code, message, item, itemNotFound }]
    error.cancellationReasons; // raw DynamoDB CancellationReasons (with Item unmarshalled)
  }
}
```

Key failure fields:

- `failure.role`: `"main"`, `"unique_create"`, or `"unique_delete"`.
- `failure.constraintField`: Set to the field name (for example `"email"`) when a unique-constraint item failed, without an extra `GetItem` read.
- `failure.item`: The unmarshalled pre-image of the item DynamoDB evaluated the condition against (returned via `ReturnValuesOnConditionCheckFailure: "ALL_OLD"` at zero extra WCU).
- `failure.itemNotFound`: `true` when an `existsGuard` on a guarded `updateOp` or `deleteOp` failed because the row did not exist.

## Hooks and Request Batch Context

- **`beforeSave` / `beforeDelete`**: Run during op preparation before building DynamoDB expressions (matching single-item writes).
- **`afterSave` / `afterDelete`**: Run **once per op, in op order, only after the transaction commits**. Nothing fires on a cancelled transaction. For blind/atomic `updateOp` calls (such as `{ directShareCount: "+1" }`), DynamoBao skips any read-back unless an `afterSave` hook is registered on that model.
- **Loader cache invalidation**: When `transact()` runs inside `runWithBatchContext()`, a committed transaction evicts every mutated item from the request-scoped loader cache (including clearing cached `ObjectNotFound` misses on `createOp`, and propagating evictions out of `ctx.fresh()`). `conditionCheckOp` items are not evicted.
- **Consumed capacity**: Transaction write capacity is accumulated into `getBatchContextCapacity().write`.

## Multi-Tenancy

Each op snapshots its tenant from `Model.manager.getTenantId()` when the op builder is called (supporting both `TenantContext.runWithTenant()` and tenant-bound models from `bindModelsToTenant()`):

- If tenancy is enabled and no tenant is active, calling any `*Op()` builder fails closed immediately with `ConfigurationError`.
- Ops keep the tenant keys they were built with even if `transact()` is called outside the `runWithTenant()` scope.
- Mixing ops from different tenants (including mixing app-tenant models with `ctx.adminModels`) is refused with `ConfigurationError` before sending anything to DynamoDB.

## Limits and Costs

- **100-item limit**: DynamoDB allows at most 100 items per `TransactWriteItems` call, **counting unique-constraint items** (for example, creating a record with one unique constraint counts as 2 items). `transact()` refuses transactions exceeding 100 items before sending, reporting the exact item count.
- **Distinct keys**: Every item in a transaction must target a distinct `(TableName, _pk, _sk)` key, including unique-constraint items. Two ops targeting the same primary key or claiming the same unique value are refused with `ValidationError` before sending.
- **4 MB payload limit**: DynamoDB enforces a 4 MB total size limit across all items in a single transaction.
- **2× write capacity**: DynamoDB bills transactional writes at twice the WCU of standard writes (one prepare phase plus one commit phase).
- **Empty list**: `await transact([])` is a no-op and returns `[]`.
