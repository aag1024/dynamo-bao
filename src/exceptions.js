/**
 * @fileoverview
 * Custom exception classes for dynamo-bao library.
 * These provide more specific error types than generic Error objects.
 */

/**
 * Base class for all dynamo-bao exceptions
 */
class BaoError extends Error {
  constructor(message, code = null) {
    super(message);
    this.name = this.constructor.name;
    this.code = code;
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * Thrown when model configuration is invalid
 * Examples: missing modelPrefix, invalid field names, invalid index configurations
 */
class ConfigurationError extends BaoError {
  constructor(message, modelName = null) {
    super(message);
    this.modelName = modelName;
  }
}

/**
 * Thrown when field validation fails
 * Examples: required field missing, invalid ULID format, type validation failures
 */
class ValidationError extends BaoError {
  constructor(message, fieldName = null, value = null) {
    super(message);
    this.fieldName = fieldName;
    this.value = value;
  }
}

/**
 * Thrown when query construction or execution fails
 * Examples: invalid operators, field not found, index not found, malformed conditions
 */
class QueryError extends BaoError {
  constructor(message, indexName = null, fieldName = null) {
    super(message);
    this.indexName = indexName;
    this.fieldName = fieldName;
  }
}

/**
 * Thrown when a database item is not found
 * This is distinct from the existing ObjectNotFound class which is a result wrapper
 */
class ItemNotFoundError extends BaoError {
  constructor(message = "Item not found", primaryId = null) {
    super(message);
    this.primaryId = primaryId;
  }
}

/**
 * Thrown when DynamoDB operations fail due to conditions
 * Examples: conditional check failures, unique constraint violations
 */
class ConditionalError extends BaoError {
  constructor(message, operation = null, condition = null) {
    super(message);
    this.operation = operation;
    this.condition = condition;
  }
}

/**
 * Thrown when data parsing or conversion fails
 * Examples: invalid primary ID format, JSON parsing errors, type conversion failures
 */
class DataFormatError extends BaoError {
  constructor(message, data = null, expectedFormat = null) {
    super(message);
    this.data = data;
    this.expectedFormat = expectedFormat;
  }
}

/**
 * Thrown by a persistence method called on an instance hydrated with
 * `Model.fromRemote()`. Such an instance is a read-only view of a row a
 * remote procedure returned; writes and related loads belong in a procedure.
 */
class DetachedInstanceError extends BaoError {
  constructor(modelName, method) {
    super(
      `${modelName}.${method}() was called on a detached instance (hydrated with fromRemote). ` +
        "Detached rows are read-only; do the write or load in a procedure and call it with remote(...).call().",
    );
    this.modelName = modelName;
    this.method = method;
  }
}

/**
 * Thrown when a DynamoDB TransactWriteItems call is cancelled (e.g.
 * ConditionalCheckFailed, TransactionConflict). Maps DynamoDB's flat
 * CancellationReasons back to the caller's logical op indexes.
 */
class TransactionCanceledError extends BaoError {
  constructor(message, { failures = [], cancellationReasons = [], cause = null } = {}) {
    const primary = failures[0] || null;
    super(message, primary ? primary.code : null);
    this.failures = failures;
    this.cancellationReasons = cancellationReasons;
    this.opIndex = primary ? primary.opIndex : null;
    this.reason = primary ? primary.code : null;
    this.item = primary && primary.item !== undefined ? primary.item : undefined;
    if (cause) {
      this.cause = cause;
    }
  }
}

module.exports = {
  BaoError,
  ConfigurationError,
  ValidationError,
  QueryError,
  ItemNotFoundError,
  ConditionalError,
  DataFormatError,
  DetachedInstanceError,
  TransactionCanceledError,
};
