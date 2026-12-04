const { defaultLogger: logger } = require("../utils/logger");
const {
  TtlFieldClass,
  StringSetFieldClass,
  MapFieldClass,
} = require("../fields");
const { PrimaryKeyConfig } = require("../model-config");
const { ConfigurationError } = require("../exceptions");
const {
  GSI_INDEX_ID1,
  GSI_INDEX_ID2,
  GSI_INDEX_ID3,
  GSI_INDEX_ID4,
  GSI_INDEX_ID5,
  UNIQUE_CONSTRAINT_ID1,
  UNIQUE_CONSTRAINT_ID2,
  UNIQUE_CONSTRAINT_ID3,
} = require("../constants");

const VALID_MODEL_PREFIX_PK_MODES = new Set([
  "legacy",
  "migrating",
  "tenant-scoped",
]);

const ValidationMethods = {
  /**
   *
   * @function _validateConfiguration
   *@memberof BaoModel
   * @private
   * @throws {Error} If modelPrefix is not defined
   * @throws {Error} If primaryKey is not defined
   * @throws {Error} If TTL field is incorrectly named
   * @throws {Error} If field names start with underscore
   * @throws {Error} If index names start with underscore
   * @throws {Error} If index IDs are invalid
   * @throws {Error} If constraint IDs are invalid
   *
   * @example
   * const model = new DynamoModel();
   * model._validateConfiguration();
   *
   * @description
   * Validates the model configuration. This is called by the code generator
   * and should not need to be called directly.
   *
   * Performs the following validations:
   * - Ensures modelPrefix is defined
   * - Ensures primaryKey is defined
   * - Validates TTL field naming
   * - Ensures primary key fields are marked as required
   * - Validates field naming conventions
   * - Validates index configurations
   * - Validates unique constraints
   */
  _validateConfiguration() {
    if (!this.modelPrefix) {
      throw new ConfigurationError(
        `${this.name} must define a modelPrefix`,
        this.name,
      );
    }

    if (!this.primaryKey) {
      throw new ConfigurationError(
        `${this.name} must define a primaryKey`,
        this.name,
      );
    }

    if (this.primaryKey.pk === "modelPrefix") {
      const configuredMode = this._config?.keyMigration?.modelPrefixPkMode;

      if (configuredMode !== undefined) {
        if (!VALID_MODEL_PREFIX_PK_MODES.has(configuredMode)) {
          throw new ConfigurationError(
            `${this.name} has invalid keyMigration.modelPrefixPkMode "${configuredMode}". ` +
              `Expected one of: "legacy", "migrating", or "tenant-scoped".`,
            this.name,
          );
        }
      } else if (this._config?.tenancy?.enabled) {
        throw new ConfigurationError(
          `${this.name} uses modelPrefix as its primary partition key with tenancy enabled. ` +
            `Set keyMigration.modelPrefixPkMode to "legacy", "migrating", or "tenant-scoped". ` +
            `Use "tenant-scoped" for new apps.`,
          this.name,
        );
      }
    }

    // Update to use TtlFieldClass instead of TtlField
    Object.entries(this.fields).forEach(([fieldName, field]) => {
      if (field instanceof TtlFieldClass && fieldName !== "ttl") {
        throw new ConfigurationError(
          `TtlField must be named 'ttl', found '${fieldName}' in ${this.name}`,
          this.name,
        );
      }
    });

    // Ensure primary key fields are required and indexable
    const pkField = this._getField(this.primaryKey.pk);
    if (pkField instanceof StringSetFieldClass || pkField instanceof MapFieldClass) {
      throw new ConfigurationError(
        `${pkField.constructor.name} '${this.primaryKey.pk}' cannot be used as primary partition key in ${this.name}`,
        this.name,
      );
    }
    if (!pkField.required) {
      logger.warn(
        `Warning: Primary key field '${this.primaryKey.pk}' in ${this.name} was not explicitly marked as required. Marking as required automatically.`,
      );
      pkField.required = true;
    }

    const skField = this._getField(this.primaryKey.sk);
    if (skField instanceof StringSetFieldClass || skField instanceof MapFieldClass) {
      throw new ConfigurationError(
        `${skField.constructor.name} '${this.primaryKey.sk}' cannot be used as primary sort key in ${this.name}`,
        this.name,
      );
    }
    if (!skField.required && this.primaryKey.sk !== "modelPrefix") {
      logger.warn(
        `Warning: Sort key field '${this.primaryKey.sk}' in ${this.name} was not explicitly marked as required. Marking as required automatically.`,
      );
      skField.required = true;
    }

    // Validate field names don't start with underscore
    Object.keys(this.fields).forEach((fieldName) => {
      if (fieldName.startsWith("_")) {
        throw new ConfigurationError(
          `Field name '${fieldName}' in ${this.name} cannot start with underscore`,
          this.name,
        );
      }
    });

    const validIndexIds = [
      GSI_INDEX_ID1,
      GSI_INDEX_ID2,
      GSI_INDEX_ID3,
      GSI_INDEX_ID4,
      GSI_INDEX_ID5,
      undefined,
    ]; // undefined for PK-based indexes

    // Validate index names and referenced fields
    Object.entries(this.indexes).forEach(([indexName, index]) => {
      // Check if index name starts with underscore
      if (indexName.startsWith("_")) {
        throw new ConfigurationError(
          `Index name '${indexName}' in ${this.name} cannot start with underscore`,
          this.name,
        );
      }

      // Check if referenced fields start with underscore
      if (index.pk !== "modelPrefix" && index.pk.startsWith("_")) {
        throw new ConfigurationError(
          `Index '${indexName}' references invalid field '${index.pk}' (cannot start with underscore)`,
          this.name,
        );
      }
      if (index.sk !== "modelPrefix" && index.sk.startsWith("_")) {
        throw new ConfigurationError(
          `Index '${indexName}' references invalid field '${index.sk}' (cannot start with underscore)`,
          this.name,
        );
      }

      // Check if this index matches the primary key configuration
      const isPrimaryKeyIndex =
        index instanceof PrimaryKeyConfig &&
        index.pk === this.primaryKey.pk &&
        index.sk === this.primaryKey.sk;

      if (!validIndexIds.includes(index.indexId) && !isPrimaryKeyIndex) {
        throw new ConfigurationError(
          `Invalid index ID ${index.indexId} in ${this.name}`,
          this.name,
        );
      }

      // These will throw errors if the fields don't exist
      const idxPkField = this._getField(index.pk);
      const idxSkField = this._getField(index.sk);

      // StringSetField and MapField cannot be indexed
      if (
        idxPkField instanceof StringSetFieldClass ||
        idxPkField instanceof MapFieldClass
      ) {
        throw new ConfigurationError(
          `${idxPkField.constructor.name} '${index.pk}' cannot be used as partition key in index '${indexName}' in ${this.name}`,
          this.name,
        );
      }
      if (
        idxSkField instanceof StringSetFieldClass ||
        idxSkField instanceof MapFieldClass
      ) {
        throw new ConfigurationError(
          `${idxSkField.constructor.name} '${index.sk}' cannot be used as sort key in index '${indexName}' in ${this.name}`,
          this.name,
        );
      }
    });

    // Validate iteration configuration
    if (this.hasOwnProperty("iterable")) {
      if (typeof this.iterable !== "boolean") {
        throw new ConfigurationError(
          `iterable must be a boolean in ${this.name}`,
          this.name,
        );
      }

      if (this.iterable) {
        if (!this.hasOwnProperty("iterationBuckets")) {
          this.iterationBuckets = 100; // Set default
        } else {
          if (
            !Number.isInteger(this.iterationBuckets) ||
            this.iterationBuckets < 1 ||
            this.iterationBuckets > 1000
          ) {
            throw new ConfigurationError(
              `iterationBuckets must be an integer between 1 and 1000 in ${this.name}`,
              this.name,
            );
          }
        }
      }
    } else {
      this.iterable = false;
    }

    // Validate searchable configuration. Catches the case where a model has
    // `searchable: true` but no `searchConfig` (e.g., hand-written class or
    // partially-regenerated codebase) — better to fail loudly at registration
    // than silently skip _searchText computation on every save.
    if (this.searchable === true) {
      if (!this.searchConfig || typeof this.searchConfig !== "object") {
        throw new ConfigurationError(
          `${this.name} has \`searchable: true\` but no \`searchConfig\`. ` +
            `Re-run codegen, or set \`static searchConfig = { fields: [...] }\` ` +
            `on the class.`,
          this.name,
        );
      }
      if (
        !Array.isArray(this.searchConfig.fields) ||
        this.searchConfig.fields.length === 0
      ) {
        throw new ConfigurationError(
          `${this.name} \`searchConfig.fields\` must be a non-empty array.`,
          this.name,
        );
      }
      for (const fieldName of this.searchConfig.fields) {
        const fieldDef = this.fields[fieldName];
        if (!fieldDef) {
          throw new ConfigurationError(
            `${this.name} \`searchConfig.fields\` references "${fieldName}" but ` +
              `that field is not defined on the model.`,
            this.name,
          );
        }
      }
    }

    // Validate unique constraints
    const validConstraintIds = [
      UNIQUE_CONSTRAINT_ID1,
      UNIQUE_CONSTRAINT_ID2,
      UNIQUE_CONSTRAINT_ID3,
    ];

    Object.values(this.uniqueConstraints || {}).forEach((constraint) => {
      if (!validConstraintIds.includes(constraint.constraintId)) {
        throw new ConfigurationError(
          `Invalid constraint ID ${constraint.constraintId} in ${this.name}`,
          this.name,
        );
      }

      if (!this._getField(constraint.field)) {
        throw new ConfigurationError(
          `Unique constraint field '${constraint.field}' not found in ${this.name} fields`,
          this.name,
        );
      }
    });
  },
};

module.exports = ValidationMethods;
