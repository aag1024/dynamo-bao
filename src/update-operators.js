const { UpdateCommand } = require("./dynamodb-client");
const { ValidationError } = require("./exceptions");
const { _accumulateCapacityToContext } = require("./mixins/batch-loading-mixin");

const UPDATE_OPERATOR = Symbol("dynamo-bao.updateOperator");
const SET_OPS = new Set(["$add", "$remove"]);
const MAP_OPS = new Set(["$set", "$unset"]);
const ALL_UPDATE_OPS = new Set(["$add", "$remove", "$set", "$unset"]);

const INVALID_PATH_RE =
  /document path provided in the update expression is invalid for update/i;

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    !(value instanceof Date) &&
    !(value instanceof Set) &&
    !(value instanceof Map) &&
    !Buffer.isBuffer(value) &&
    !(value instanceof Uint8Array)
  );
}

function hasUpdateOperatorKeys(value) {
  if (!isPlainObject(value)) return false;
  return Object.keys(value).some((k) => ALL_UPDATE_OPS.has(k));
}

function isParsedUpdateOperator(value) {
  return Boolean(value && value[UPDATE_OPERATOR] === true);
}

function assertFieldAllowsOperators(model, fieldName, value) {
  const pkFields = new Set(
    [model.primaryKey?.pk, model.primaryKey?.sk].filter(
      (f) => f && f !== "modelPrefix",
    ),
  );
  if (pkFields.has(fieldName)) {
    throw new ValidationError(
      `Update operators cannot be used on primary key field "${fieldName}"`,
      fieldName,
      value,
    );
  }

  for (const index of Object.values(model.indexes || {})) {
    if (index.indexId === undefined) continue;
    if (index.pk === fieldName || index.sk === fieldName) {
      throw new ValidationError(
        `Update operators cannot be used on indexed field "${fieldName}"`,
        fieldName,
        value,
      );
    }
  }

  for (const constraint of Object.values(model.uniqueConstraints || {})) {
    if (constraint.field === fieldName) {
      throw new ValidationError(
        `Update operators cannot be used on unique constraint field "${fieldName}"`,
        fieldName,
        value,
      );
    }
  }

  if (
    model.searchable &&
    model.searchConfig?.fields &&
    model.searchConfig.fields.includes(fieldName)
  ) {
    throw new ValidationError(
      `Update operators cannot be used on searchable field "${fieldName}"`,
      fieldName,
      value,
    );
  }
}

/**
 * If `value` contains update operator keys ($add, $remove, $set, $unset),
 * validate and return a normalized operator descriptor; otherwise return null.
 */
function parseUpdateOperator(model, fieldName, field, value, { isNew = false } = {}) {
  if (!hasUpdateOperatorKeys(value)) {
    return null;
  }

  if (isNew) {
    throw new ValidationError(
      `Update operators cannot be used when creating an item (field "${fieldName}")`,
      fieldName,
      value,
    );
  }

  const keys = Object.keys(value);
  for (const k of keys) {
    if (!ALL_UPDATE_OPS.has(k)) {
      throw new ValidationError(
        `Cannot combine update operators with plain key "${k}" on field "${fieldName}"`,
        fieldName,
        value,
      );
    }
  }

  assertFieldAllowsOperators(model, fieldName, value);

  const { StringSetFieldClass, MapFieldClass } = require("./fields");

  if (field instanceof StringSetFieldClass) {
    for (const k of keys) {
      if (!SET_OPS.has(k)) {
        throw new ValidationError(
          `Operator "${k}" is not supported on StringSetField "${fieldName}" (use $add or $remove)`,
          fieldName,
          value,
        );
      }
    }
    if (value.$add !== undefined && value.$remove !== undefined) {
      throw new ValidationError(
        `Cannot combine $add and $remove on StringSetField "${fieldName}" in one update`,
        fieldName,
        value,
      );
    }

    const op = value.$add !== undefined ? "$add" : "$remove";
    const raw = value[op];
    if (!Array.isArray(raw) && !(raw instanceof Set)) {
      throw new ValidationError(
        `${op} on StringSetField "${fieldName}" requires an array or Set of strings`,
        fieldName,
        value,
      );
    }

    const items = [...new Set(raw instanceof Set ? [...raw] : raw)];
    if (items.length === 0) {
      throw new ValidationError(
        `${op} on StringSetField "${fieldName}" requires at least one string value`,
        fieldName,
        value,
      );
    }

    if (field.maxMemberCount && items.length > field.maxMemberCount) {
      throw new ValidationError(
        `${op} on StringSetField "${fieldName}" exceeds maximum member count of ${field.maxMemberCount}`,
        fieldName,
        value,
      );
    }

    for (const item of items) {
      if (typeof item !== "string" || item.length === 0) {
        throw new ValidationError(
          `${op} on StringSetField "${fieldName}" requires non-empty string values`,
          fieldName,
          value,
        );
      }
      if (field.maxStringLength && item.length > field.maxStringLength) {
        throw new ValidationError(
          `String in ${op} for "${fieldName}" exceeds maximum length of ${field.maxStringLength}`,
          fieldName,
          value,
        );
      }
    }

    return {
      [UPDATE_OPERATOR]: true,
      kind: "set",
      op,
      values: items,
    };
  }

  if (field instanceof MapFieldClass) {
    for (const k of keys) {
      if (!MAP_OPS.has(k)) {
        throw new ValidationError(
          `Operator "${k}" is not supported on MapField "${fieldName}" (use $set or $unset)`,
          fieldName,
          value,
        );
      }
    }

    let setEntries = null;
    if (value.$set !== undefined) {
      if (!isPlainObject(value.$set)) {
        throw new ValidationError(
          `$set on MapField "${fieldName}" requires a plain object`,
          fieldName,
          value,
        );
      }
      const setKeys = Object.keys(value.$set);
      if (setKeys.length === 0) {
        throw new ValidationError(
          `$set on MapField "${fieldName}" requires at least one key`,
          fieldName,
          value,
        );
      }
      setEntries = {};
      for (const k of setKeys) {
        if (typeof k !== "string" || k.length === 0) {
          throw new ValidationError(
            `$set keys on MapField "${fieldName}" must be non-empty strings`,
            fieldName,
            value,
          );
        }
        if (value.$set[k] === undefined) {
          throw new ValidationError(
            `$set value for key "${k}" on MapField "${fieldName}" cannot be undefined (use $unset to remove a key)`,
            fieldName,
            value,
          );
        }
        Object.defineProperty(setEntries, k, {
          value: value.$set[k],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }

    let unsetKeys = null;
    if (value.$unset !== undefined) {
      const rawUnset = value.$unset;
      if (!Array.isArray(rawUnset) && !(rawUnset instanceof Set)) {
        throw new ValidationError(
          `$unset on MapField "${fieldName}" requires an array or Set of key names`,
          fieldName,
          value,
        );
      }
      const deduped = [...new Set(rawUnset instanceof Set ? [...rawUnset] : rawUnset)];
      if (deduped.length === 0) {
        throw new ValidationError(
          `$unset on MapField "${fieldName}" requires at least one key`,
          fieldName,
          value,
        );
      }
      for (const k of deduped) {
        if (typeof k !== "string" || k.length === 0) {
          throw new ValidationError(
            `$unset keys on MapField "${fieldName}" must be non-empty strings`,
            fieldName,
            value,
          );
        }
      }
      unsetKeys = deduped;
    }

    if (setEntries && unsetKeys) {
      for (const k of unsetKeys) {
        if (Object.prototype.hasOwnProperty.call(setEntries, k)) {
          throw new ValidationError(
            `Cannot both $set and $unset key "${k}" on MapField "${fieldName}" in one update`,
            fieldName,
            value,
          );
        }
      }
    }

    return {
      [UPDATE_OPERATOR]: true,
      kind: "map",
      set: setEntries,
      unset: unsetKeys,
    };
  }

  throw new ValidationError(
    `Update operator ${keys.join(", ")} is not supported on field "${fieldName}" (${field.constructor.name})`,
    fieldName,
    value,
  );
}

/**
 * Returns true if the DynamoDB error indicates a nested map SET failed because
 * the parent map attribute does not yet exist on the item.
 */
function isInvalidUpdatePathError(error) {
  if (!error) return false;
  if (
    error.name === "ValidationException" &&
    INVALID_PATH_RE.test(error.message || "")
  ) {
    return true;
  }
  if (
    error.name === "TransactionCanceledException" &&
    Array.isArray(error.CancellationReasons)
  ) {
    return error.CancellationReasons.some(
      (r) =>
        r &&
        r.Code === "ValidationError" &&
        INVALID_PATH_RE.test(r.Message || ""),
    );
  }
  return false;
}

/**
 * Idempotently initialize one or more absent map attributes to `{}` on an
 * existing item using `if_not_exists(#m, :empty)`, guarded by
 * `attribute_exists(_pk)`. Safe under concurrent writers: if another writer
 * initialized the map first, `if_not_exists` preserves their data.
 */
async function initAbsentMapFields(documentClient, tableName, key, fieldNames) {
  const uniqueFields = [...new Set(fieldNames)];
  if (uniqueFields.length === 0) return;

  const names = { "#__existsPk": "_pk" };
  const setParts = [];
  uniqueFields.forEach((fieldName, idx) => {
    const placeholder = `#__mi${idx + 1}`;
    names[placeholder] = fieldName;
    setParts.push(`${placeholder} = if_not_exists(${placeholder}, :__miEmpty)`);
  });

  try {
    const resp = await documentClient.send(
      new UpdateCommand({
        TableName: tableName,
        Key: key,
        UpdateExpression: `SET ${setParts.join(", ")}`,
        ConditionExpression: "attribute_exists(#__existsPk)",
        ExpressionAttributeNames: names,
        ExpressionAttributeValues: { ":__miEmpty": {} },
        ReturnConsumedCapacity: "TOTAL",
      }),
    );
    if (resp?.ConsumedCapacity?.CapacityUnits) {
      _accumulateCapacityToContext(resp.ConsumedCapacity.CapacityUnits, "write");
    }
  } catch (error) {
    // If the row was deleted concurrently, let the subsequent retry surface
    // the standard ItemNotFoundError / TransactionCanceledError.
    if (error.name === "ConditionalCheckFailedException") {
      return;
    }
    throw error;
  }
}

module.exports = {
  UPDATE_OPERATOR,
  isPlainObject,
  hasUpdateOperatorKeys,
  isParsedUpdateOperator,
  parseUpdateOperator,
  isInvalidUpdatePathError,
  initAbsentMapFields,
};
