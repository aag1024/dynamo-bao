const { ulid } = require("ulid");
const { TransactWriteCommand } = require("./dynamodb-client");
const { defaultLogger: logger } = require("./utils/logger");
const { pluginManager } = require("./plugin-manager");
const { retryOperation } = require("./utils/retry-helper");
const { TenantContext } = require("./tenant-context");
const { _accumulateCapacityToContext } = require("./mixins/batch-loading-mixin");
const {
  isInvalidUpdatePathError,
  initAbsentMapFields,
} = require("./update-operators");
const {
  ValidationError,
  ConfigurationError,
  TransactionCanceledError,
} = require("./exceptions");

const TRANSACT_OP = Symbol("dynamo-bao.transactOp");
const MAX_TRANSACT_ITEMS = 100;
const MAX_TOKEN_LENGTH = 36;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_BASE_DELAY_MS = 25;

function runInCapturedTenant(tenantId, fn) {
  return TenantContext._runWithExactTenant(tenantId ?? null, fn);
}

function getTransactItemKey(item) {
  if (item.Put) {
    return {
      tableName: item.Put.TableName,
      pk: item.Put.Item._pk,
      sk: item.Put.Item._sk,
    };
  }
  if (item.Update) {
    return {
      tableName: item.Update.TableName,
      pk: item.Update.Key._pk,
      sk: item.Update.Key._sk,
    };
  }
  if (item.Delete) {
    return {
      tableName: item.Delete.TableName,
      pk: item.Delete.Key._pk,
      sk: item.Delete.Key._sk,
    };
  }
  if (item.ConditionCheck) {
    return {
      tableName: item.ConditionCheck.TableName,
      pk: item.ConditionCheck.Key._pk,
      sk: item.ConditionCheck.Key._sk,
    };
  }
  throw new ValidationError("Unknown TransactWrite item shape");
}

function formatFailureSummary(failure) {
  const target =
    failure.role === "unique_create" || failure.role === "unique_delete"
      ? `${failure.model}.${failure.operation}, unique constraint "${failure.constraintField}"`
      : `${failure.model}.${failure.operation}${failure.primaryId ? ` id=${failure.primaryId}` : ""}`;
  const detail = failure.itemNotFound ? " (item not found)" : "";
  return `op ${failure.opIndex} (${target}): ${failure.code}${detail}`;
}

function mapCancellationReasons(cancellationReasons, itemMapping) {
  const failures = [];
  if (!Array.isArray(cancellationReasons)) {
    return failures;
  }

  for (let i = 0; i < cancellationReasons.length; i++) {
    const reason = cancellationReasons[i];
    if (!reason || !reason.Code || reason.Code === "None") {
      continue;
    }

    const meta = itemMapping[i];
    const hasItem = reason.Item !== undefined && reason.Item !== null;
    const itemNotFound =
      reason.Code === "ConditionalCheckFailed" &&
      Boolean(meta?.hasExistsGuard) &&
      !hasItem;

    failures.push({
      opIndex: meta ? meta.opIndex : i,
      itemIndex: i,
      model: meta ? meta.model.name : null,
      primaryId: meta ? meta.primaryId : null,
      operation: meta ? meta.operation : null,
      role: meta ? meta.role : "main",
      constraintField: meta?.constraintField || null,
      code: reason.Code,
      message: reason.Message || null,
      item: hasItem ? reason.Item : undefined,
      itemNotFound,
    });
  }

  return failures;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function computeJitteredBackoff(baseDelayMs, attempt) {
  const ceiling = baseDelayMs * Math.pow(2, attempt - 1);
  return Math.max(1, Math.round(ceiling * (0.5 + Math.random())));
}

/**
 * Commit multiple model operations atomically in a single DynamoDB
 * TransactWriteItems call.
 *
 * @param {Array} ops - Array of op descriptors returned by Model.createOp,
 *   Model.updateOp, Model.deleteOp, or Model.conditionCheckOp.
 * @param {Object} [options]
 * @param {string} [options.clientRequestToken] - Optional idempotency token
 *   (1-36 characters). Defaults to a generated ULID.
 * @param {number} [options.maxAttempts=3] - Total attempts on TransactionConflict.
 * @param {number} [options.baseDelayMs=25] - Base backoff delay (ms) for jittered
 *   exponential backoff on TransactionConflict.
 * @returns {Promise<Array>} Per-op results aligned with `ops`.
 */
async function transact(ops, options = {}) {
  if (!Array.isArray(ops)) {
    throw new ValidationError("transact() requires an array of operations");
  }

  const {
    clientRequestToken,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    baseDelayMs = DEFAULT_BASE_DELAY_MS,
  } = options;

  if (clientRequestToken !== undefined) {
    if (
      typeof clientRequestToken !== "string" ||
      clientRequestToken.length === 0 ||
      clientRequestToken.length > MAX_TOKEN_LENGTH
    ) {
      throw new ValidationError(
        `clientRequestToken must be a string between 1 and ${MAX_TOKEN_LENGTH} characters`,
      );
    }
  }

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new ValidationError("maxAttempts must be a positive integer");
  }

  if (ops.length === 0) {
    return [];
  }

  for (let i = 0; i < ops.length; i++) {
    if (!ops[i] || ops[i][TRANSACT_OP] !== true) {
      throw new ValidationError(
        `transact() op at index ${i} must be created by Model.createOp, updateOp, deleteOp, or conditionCheckOp`,
      );
    }
  }

  // Enforce single-tenant transactions before doing any reads or writes
  const expectedTenantId = ops[0].tenantId;
  for (let i = 1; i < ops.length; i++) {
    if (ops[i].tenantId !== expectedTenantId) {
      throw new ConfigurationError(
        `Cannot mix tenants in one transaction: op 0 has tenant ${JSON.stringify(expectedTenantId)} ` +
          `but op ${i} has tenant ${JSON.stringify(ops[i].tenantId)}`,
      );
    }
  }

  const documentClient = ops[0].documentClient;
  if (!documentClient) {
    throw new ConfigurationError(
      `Model ${ops[0].model.name} has no documentClient configured; call initModels() before transact()`,
    );
  }
  for (let i = 1; i < ops.length; i++) {
    if (ops[i].documentClient !== documentClient) {
      throw new ConfigurationError(
        `Cannot mix models using different DynamoDB clients in one transaction: ` +
          `op 0 (${ops[0].model.name}) and op ${i} (${ops[i].model.name}) have different documentClient instances`,
      );
    }
  }

  // Prepare all ops in parallel under their captured tenant context
  const preparedOps = await Promise.all(
    ops.map((op) => runInCapturedTenant(op.tenantId, () => op._prepare())),
  );

  // Flatten items and build itemIndex -> logical op metadata
  const flatItems = [];
  const itemMapping = [];
  const seenKeys = new Map();

  for (let opIndex = 0; opIndex < preparedOps.length; opIndex++) {
    const prepared = preparedOps[opIndex];
    for (let j = 0; j < prepared.transactItems.length; j++) {
      const transactItem = prepared.transactItems[j];
      const meta = prepared.itemMeta[j] || { role: "main" };
      const { tableName, pk, sk } = getTransactItemKey(transactItem);
      const keyId = `${tableName}\0${pk}\0${sk}`;

      if (seenKeys.has(keyId)) {
        const prev = seenKeys.get(keyId);
        const detail =
          meta.role === "unique_create" || meta.role === "unique_delete"
            ? ` (unique constraint "${meta.constraintField}")`
            : "";
        throw new ValidationError(
          `Transaction targets duplicate key (${pk}, ${sk})${detail}: ` +
            `op ${prev.opIndex} (${prev.model}) and op ${opIndex} (${prepared.model.name})`,
        );
      }

      seenKeys.set(keyId, { opIndex, model: prepared.model.name });
      flatItems.push(transactItem);
      itemMapping.push({
        opIndex,
        model: prepared.model,
        primaryId: prepared.primaryId,
        operation: prepared.type,
        role: meta.role,
        constraintField: meta.constraintField || null,
        hasExistsGuard: Boolean(meta.hasExistsGuard),
      });
    }
  }

  if (flatItems.length > MAX_TRANSACT_ITEMS) {
    throw new ValidationError(
      `Transaction has ${flatItems.length} items (including unique-constraint items), ` +
        `which exceeds DynamoDB's limit of ${MAX_TRANSACT_ITEMS} items`,
    );
  }

  if (logger.isDebugEnabled()) {
    logger.debug("transact() items", JSON.stringify(flatItems, null, 2));
  }

  // Generate token once before retries so both network retries and
  // TransactionConflict retries resend the exact same payload and token.
  const token = clientRequestToken ?? ulid();
  const commandInput = {
    TransactItems: flatItems,
    ClientRequestToken: token,
    ReturnConsumedCapacity: "TOTAL",
  };

  let response;
  let mapInitAttempts = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      response = await retryOperation(() =>
        documentClient.send(new TransactWriteCommand(commandInput)),
      );
      break;
    } catch (error) {
      if (mapInitAttempts < 2 && isInvalidUpdatePathError(error)) {
        let opsToInit = [];
        let blockedByOtherFailure = false;

        if (
          error.name === "TransactionCanceledException" &&
          Array.isArray(error.CancellationReasons)
        ) {
          const failures = mapCancellationReasons(
            error.CancellationReasons,
            itemMapping,
          );
          blockedByOtherFailure = failures.some(
            (f) => f.code !== "ValidationError" && f.code !== "TransactionConflict",
          );
          if (!blockedByOtherFailure) {
            const seenOpIndexes = new Set();
            for (const f of failures) {
              if (f.code === "ValidationError" && !seenOpIndexes.has(f.opIndex)) {
                const prepared = preparedOps[f.opIndex];
                if (prepared?.mapSetFields?.length > 0) {
                  seenOpIndexes.add(f.opIndex);
                  opsToInit.push(prepared);
                }
              }
            }
          }
        } else {
          opsToInit = preparedOps.filter((p) => p?.mapSetFields?.length > 0);
        }

        if (!blockedByOtherFailure && opsToInit.length > 0) {
          mapInitAttempts++;
          await Promise.all(
            opsToInit.map((op) =>
              initAbsentMapFields(
                documentClient,
                op.table,
                op.writeKey,
                op.mapSetFields,
              ),
            ),
          );
          attempt--;
          continue;
        }
      }

      if (error.name !== "TransactionCanceledException") {
        throw error;
      }

      const failures = mapCancellationReasons(
        error.CancellationReasons,
        itemMapping,
      );
      const isPureConflict =
        failures.length > 0 &&
        failures.every((f) => f.code === "TransactionConflict");

      if (isPureConflict && attempt < maxAttempts) {
        const delayMs = computeJitteredBackoff(baseDelayMs, attempt);
        logger.debug(
          `transact() conflict on attempt ${attempt}/${maxAttempts}, retrying in ${delayMs}ms`,
        );
        await sleep(delayMs);
        continue;
      }

      const summary =
        failures.length > 0
          ? failures.map(formatFailureSummary).join("; ")
          : error.message;
      throw new TransactionCanceledError(`Transaction cancelled: ${summary}`, {
        failures,
        cancellationReasons: error.CancellationReasons || [],
        cause: error,
      });
    }
  }

  // Accumulate consumed write capacity to the request batch context
  if (response?.ConsumedCapacity) {
    const capacityArray = [].concat(response.ConsumedCapacity);
    for (const cap of capacityArray) {
      _accumulateCapacityToContext(cap?.CapacityUnits || 0, "write");
    }
  }

  // Invalidate request-scoped loader cache for every mutated item
  for (const prepared of preparedOps) {
    if (prepared.type === "conditionCheck") continue;
    runInCapturedTenant(prepared.tenantId, () => {
      prepared.model._evictFromLoaderContext(prepared.primaryId);
    });
  }

  // Build per-op results and fire afterSave / afterDelete hooks in op order
  const results = [];
  for (const prepared of preparedOps) {
    if (prepared.type === "create") {
      await runInCapturedTenant(prepared.tenantId, () =>
        pluginManager.executeHooks(
          prepared.model.name,
          "afterSave",
          prepared.localResult,
          prepared.hookOptions,
        ),
      );
      results.push(prepared.localResult);
    } else if (prepared.type === "update") {
      let result = prepared.localResult;
      if (
        !prepared.quiet &&
        pluginManager.hasHook(prepared.model.name, "afterSave")
      ) {
        if (!result) {
          result = await runInCapturedTenant(prepared.tenantId, () =>
            prepared.model.find(prepared.primaryId, {
              batchDelay: 0,
              bypassCache: true,
            }),
          );
        }
        await runInCapturedTenant(prepared.tenantId, () =>
          pluginManager.executeHooks(
            prepared.model.name,
            "afterSave",
            result,
            prepared.hookOptions,
          ),
        );
      }
      results.push(result ?? { primaryId: prepared.primaryId });
    } else if (prepared.type === "delete") {
      await runInCapturedTenant(prepared.tenantId, () =>
        pluginManager.executeHooks(
          prepared.model.name,
          "afterDelete",
          prepared.primaryId,
          prepared.hookOptions,
        ),
      );
      results.push(prepared.localResult ?? { primaryId: prepared.primaryId });
    } else {
      results.push(null);
    }
  }

  return results;
}

module.exports = {
  transact,
  TRANSACT_OP,
  MAX_TRANSACT_ITEMS,
};
