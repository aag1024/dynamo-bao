const dynamoBao = require("../src");
const { transact, TenantContext } = dynamoBao;
const {
  BaoModel,
  PrimaryKeyConfig,
  IndexConfig,
  UniqueConstraintConfig,
} = require("../src/model");
const {
  StringField,
  StringSetField,
  MapField,
  CounterField,
  UlidField,
  CreateDateField,
  ModifiedDateField,
  VersionField,
} = require("../src/fields");
const {
  ValidationError,
  ConfigurationError,
  TransactionCanceledError,
} = require("../src/exceptions");
const { encodeValue, decodeRow } = require("../src/remote");
const { marshall, unmarshall } = require("../src/dynamodb-client");
const { pluginManager } = require("../src/plugin-manager");
const { GSI_INDEX_ID1, UNIQUE_CONSTRAINT_ID1 } = require("../src/constants");
const { ulid } = require("ulid");

class OpDoc extends BaoModel {
  static modelPrefix = "opdoc";
  static iterable = true;
  static iterationBuckets = 1;
  static searchable = true;
  static searchConfig = { fields: ["title"] };

  static fields = {
    docId: UlidField({ autoAssign: true }),
    title: StringField({ required: true }),
    status: StringField({ defaultValue: "active" }),
    slug: StringField(),
    collectionIds: StringSetField({ maxStringLength: 64 }),
    groupGrants: MapField(),
    directShareCount: CounterField({ defaultValue: 0 }),
    version: VersionField(),
    createdAt: CreateDateField(),
    modifiedAt: ModifiedDateField(),
  };

  static primaryKey = PrimaryKeyConfig("docId");
  static indexes = {
    byStatus: IndexConfig("status", "docId", GSI_INDEX_ID1),
  };
  static uniqueConstraints = {
    uniqueSlug: UniqueConstraintConfig("slug", UNIQUE_CONSTRAINT_ID1),
  };
}

class OpMembership extends BaoModel {
  static modelPrefix = "opmem";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    collectionId: StringField({ required: true }),
    documentId: StringField({ required: true }),
  };

  static primaryKey = PrimaryKeyConfig("collectionId", "documentId");
}

function attachMockClient(models, sendImpl) {
  const mockClient = { send: jest.fn(sendImpl) };
  for (const M of models) {
    M.documentClient = mockClient;
    M.table = "mock-table";
  }
  return mockClient;
}

describe("MapField unit tests", () => {
  test("MapField validates plain objects and defaults to {}", () => {
    const field = MapField();
    expect(field.getInitialValue()).toEqual({});
    expect(field.validate({ a: "read", b: 2 })).toBe(true);
    expect(field.validate(null)).toBe(true);
    expect(field.validate(undefined)).toBe(true);
    expect(() => field.validate("nope")).toThrow(ValidationError);
    expect(() => field.validate(["a"])).toThrow(ValidationError);
    expect(() => field.validate(new Set(["a"]))).toThrow(ValidationError);
    expect(() => field.validate(new Date())).toThrow(ValidationError);
    expect(() => field.toGsi({ a: 1 })).toThrow(ValidationError);
  });

  test("MapField fromDy returns a shallow copy and defaults null/undefined to {}", () => {
    const field = MapField();
    expect(field.fromDy(undefined)).toEqual({});
    expect(field.fromDy(null)).toEqual({});
    const stored = { g1: "read" };
    const hydrated = field.fromDy(stored);
    expect(hydrated).toEqual({ g1: "read" });
    expect(hydrated).not.toBe(stored);
  });

  test("MapField cannot be used as an index or primary key", () => {
    class BadIndexedMap extends BaoModel {
      static modelPrefix = "bim";
      static fields = {
        id: UlidField({ autoAssign: true }),
        meta: MapField(),
      };
      static primaryKey = PrimaryKeyConfig("id");
      static indexes = {
        byMeta: IndexConfig("meta", "id", GSI_INDEX_ID1),
      };
    }

    class BadPkMap extends BaoModel {
      static modelPrefix = "bpm";
      static fields = {
        meta: MapField(),
      };
      static primaryKey = PrimaryKeyConfig("meta");
    }

    expect(() => BadIndexedMap._validateConfiguration()).toThrow(
      ConfigurationError,
    );
    expect(() => BadPkMap._validateConfiguration()).toThrow(ConfigurationError);
  });

  test("MapField round-trips through dynamo-bao/remote codec", () => {
    TenantContext.reset();
    dynamoBao.initModels({
      aws: { region: "us-west-2" },
      db: { tableName: "mock-table" },
      tenancy: { enabled: false },
      models: { OpDoc },
    });

    const row = OpDoc._createFromDyItem({
      _pk: "opdoc#1",
      _sk: "opdoc",
      docId: ulid(),
      title: "T",
      groupGrants: { "org:g1": "read", "org:g2": "write" },
    });
    const encoded = encodeValue(row);
    expect(encoded.data.groupGrants).toEqual({
      "org:g1": "read",
      "org:g2": "write",
    });
    const decoded = decodeRow(OpDoc, encoded);
    expect(decoded.groupGrants).toEqual({
      "org:g1": "read",
      "org:g2": "write",
    });
  });

  test("MapField, $set, and marshall/unmarshall preserve prototype-named keys (__proto__, hasOwnProperty)", async () => {
    const field = MapField();
    const raw = JSON.parse(
      '{"__proto__":"editor","hasOwnProperty":"viewer","nested":{"hasOwnProperty":"admin","__proto__":"owner"}}',
    );

    // MapField.toDy preserves own __proto__ and hasOwnProperty
    const dy = field.toDy(raw);
    expect(Object.keys(dy).sort()).toEqual([
      "__proto__",
      "hasOwnProperty",
      "nested",
    ]);
    expect(Object.getOwnPropertyDescriptor(dy, "__proto__").value).toBe(
      "editor",
    );

    // marshall + unmarshall round-trip cleanly without TypeError or dropping __proto__
    const marshalled = marshall(dy);
    expect(marshalled.M.hasOwnProperty).toEqual({ S: "viewer" });
    expect(Object.getOwnPropertyDescriptor(marshalled.M, "__proto__").value).toEqual({
      S: "editor",
    });
    expect(marshalled.M.nested.M.hasOwnProperty).toEqual({ S: "admin" });
    expect(
      Object.getOwnPropertyDescriptor(marshalled.M.nested.M, "__proto__").value,
    ).toEqual({ S: "owner" });

    const unmarshalled = unmarshall(marshalled);
    expect(Object.keys(unmarshalled).sort()).toEqual([
      "__proto__",
      "hasOwnProperty",
      "nested",
    ]);
    expect(Object.getOwnPropertyDescriptor(unmarshalled, "__proto__").value).toBe(
      "editor",
    );
    expect(unmarshalled.hasOwnProperty).toBe("viewer");

    // $set preserves own __proto__ and hasOwnProperty keys in UpdateExpression
    TenantContext.reset();
    dynamoBao.initModels({
      aws: { region: "us-west-2" },
      db: { tableName: "mock-table" },
      tenancy: { enabled: false },
      models: { OpDoc },
    });
    const commands = [];
    attachMockClient([OpDoc], async (cmd) => {
      commands.push(cmd);
      return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 2 }] };
    });

    const setPayload = JSON.parse(
      '{"__proto__":"editor","hasOwnProperty":"viewer"}',
    );
    await transact([
      OpDoc.updateOp(
        ulid(),
        { groupGrants: { $set: setPayload } },
        { quiet: true },
      ),
    ]);

    const upd = commands[0].input.TransactItems[0].Update;
    expect(Object.values(upd.ExpressionAttributeNames)).toEqual(
      expect.arrayContaining(["__proto__", "hasOwnProperty"]),
    );
  });
});

describe("Server-side set and map update operators (unit)", () => {
  const MODELS = [OpDoc, OpMembership];
  let mockClient;

  beforeEach(() => {
    TenantContext.reset();
    dynamoBao.initModels({
      aws: { region: "us-west-2" },
      db: { tableName: "mock-table" },
      tenancy: { enabled: false },
      models: { OpDoc, OpMembership },
    });
    mockClient = attachMockClient(MODELS, async (cmd) => {
      if (cmd.constructor.name === "UpdateCommand") {
        return {
          Attributes: {
            _pk: cmd.input.Key._pk,
            _sk: cmd.input.Key._sk,
            docId: ulid(),
            title: "Doc",
            collectionIds: ["col-1"],
            groupGrants: { "g:1": "read" },
          },
          ConsumedCapacity: { TableName: "mock-table", CapacityUnits: 1 },
        };
      }
      return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }] };
    });
  });

  afterEach(() => {
    for (const M of MODELS) {
      pluginManager.plugins.delete(M.name);
      pluginManager.methods.delete(M.name);
    }
    TenantContext.reset();
  });

  describe("expression shapes and zero pre-reads", () => {
    test("$add and $remove on StringSetField emit ADD / DELETE with zero pre-reads (never SET)", async () => {
      const docId = ulid();
      const commands = [];
      attachMockClient(MODELS, async (cmd) => {
        commands.push(cmd);
        return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }] };
      });

      await transact([
        OpMembership.createOp({ collectionId: "col-1", documentId: docId }),
        OpDoc.updateOp(
          docId,
          { collectionIds: { $add: ["col-1", "col-1", "col-2"] } },
          {
            quiet: true,
            condition: {
              $or: [
                { collectionIds: { $exists: false } },
                { collectionIds: { $size: { $lt: 100 } } },
              ],
            },
          },
        ),
      ]);

      // Zero GetCommand pre-reads
      expect(commands.map((c) => c.constructor.name)).toEqual([
        "TransactWriteCommand",
      ]);

      const upd = commands[0].input.TransactItems[1].Update;
      expect(upd.UpdateExpression).toBe("ADD #collectionIds :collectionIds");
      // Deduplicated
      expect(upd.ExpressionAttributeValues[":collectionIds"]).toEqual([
        "col-1",
        "col-2",
      ]);
      expect(upd.ConditionExpression).toBe(
        "(attribute_not_exists(#__f1) OR size(#__f2) < :__f1) AND attribute_exists(#__existsPk)",
      );

      // Now $remove
      commands.length = 0;
      await transact([
        OpDoc.updateOp(
          docId,
          { collectionIds: { $remove: ["col-1"] } },
          { quiet: true },
        ),
      ]);
      expect(commands.map((c) => c.constructor.name)).toEqual([
        "TransactWriteCommand",
      ]);
      const remUpd = commands[0].input.TransactItems[0].Update;
      expect(remUpd.UpdateExpression).toBe(
        "DELETE #collectionIds :collectionIds",
      );
      expect(remUpd.ExpressionAttributeValues[":collectionIds"]).toEqual([
        "col-1",
      ]);
    });

    test("$set and $unset on MapField emit nested SET / REMOVE using safe expression attribute names", async () => {
      const docId = ulid();
      const commands = [];
      attachMockClient(MODELS, async (cmd) => {
        commands.push(cmd);
        return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }] };
      });

      await transact([
        OpDoc.updateOp(
          docId,
          {
            groupGrants: {
              $set: { "group#a.b:1": "editor", "group#c": "viewer" },
              $unset: ["group#old.key"],
            },
          },
          { quiet: true },
        ),
      ]);

      expect(commands.map((c) => c.constructor.name)).toEqual([
        "TransactWriteCommand",
      ]);

      const upd = commands[0].input.TransactItems[0].Update;
      expect(upd.UpdateExpression).toBe(
        "SET #groupGrants.#__m1 = :__m1, #groupGrants.#__m2 = :__m2 REMOVE #groupGrants.#__m3",
      );
      expect(upd.ExpressionAttributeNames).toMatchObject({
        "#groupGrants": "groupGrants",
        "#__m1": "group#a.b:1",
        "#__m2": "group#c",
        "#__m3": "group#old.key",
        "#__existsPk": "_pk",
      });
      expect(upd.ExpressionAttributeValues).toMatchObject({
        ":__m1": "editor",
        ":__m2": "viewer",
      });
    });

    test("single-item update() supports $add, $remove, $set, $unset with zero pre-reads and respects quiet vs non-quiet", async () => {
      const docId = ulid();
      const commands = [];
      attachMockClient(MODELS, async (cmd) => {
        commands.push(cmd);
        return {
          Attributes: {
            _pk: cmd.input.Key._pk,
            _sk: cmd.input.Key._sk,
            docId,
            title: "Doc",
            groupGrants: { "g:1": "read" },
          },
          ConsumedCapacity: { TableName: "mock-table", CapacityUnits: 1 },
        };
      });

      // With quiet: true -> no modifiedAt / version / _iter
      await OpDoc.update(
        docId,
        { groupGrants: { $set: { "g:1": "read" } } },
        { quiet: true },
      );
      expect(commands.map((c) => c.constructor.name)).toEqual(["UpdateCommand"]);
      expect(commands[0].input.UpdateExpression).toBe(
        "SET #groupGrants.#__m1 = :__m1",
      );
      expect(commands[0].input.ExpressionAttributeNames).not.toHaveProperty(
        "#modifiedAt",
      );

      // Without quiet: stamps modifiedAt & version as normal
      commands.length = 0;
      await OpDoc.update(docId, {
        groupGrants: { $set: { "g:1": "write" } },
      });
      expect(commands.map((c) => c.constructor.name)).toEqual(["UpdateCommand"]);
      expect(commands[0].input.ExpressionAttributeNames).toHaveProperty(
        "#modifiedAt",
      );
      expect(commands[0].input.ExpressionAttributeNames).toHaveProperty(
        "#version",
      );
    });
  });

  describe("absent parent map two-step fallback", () => {
    test("single-item update() with $set initializes absent parent map via if_not_exists and retries", async () => {
      const docId = ulid();
      const sent = [];
      let firstCall = true;
      attachMockClient(MODELS, async (cmd) => {
        sent.push(cmd);
        if (firstCall) {
          firstCall = false;
          const err = new Error(
            "The document path provided in the update expression is invalid for update",
          );
          err.name = "ValidationException";
          throw err;
        }
        return {
          Attributes: {
            _pk: `opdoc#${docId}`,
            _sk: "opdoc",
            docId,
            title: "Doc",
            groupGrants: { "g:1": "read" },
          },
          ConsumedCapacity: { TableName: "mock-table", CapacityUnits: 1 },
        };
      });

      const updated = await OpDoc.update(
        docId,
        { groupGrants: { $set: { "g:1": "read" } } },
        { quiet: true },
      );

      expect(updated.groupGrants).toEqual({ "g:1": "read" });
      expect(sent).toHaveLength(3);
      // 1. Initial fast-path nested SET
      expect(sent[0].input.UpdateExpression).toBe(
        "SET #groupGrants.#__m1 = :__m1",
      );
      // 2. Guarded if_not_exists map initialization
      expect(sent[1].input.UpdateExpression).toBe(
        "SET #__mi1 = if_not_exists(#__mi1, :__miEmpty)",
      );
      expect(sent[1].input.ConditionExpression).toBe(
        "attribute_exists(#__existsPk)",
      );
      expect(sent[1].input.ExpressionAttributeValues[":__miEmpty"]).toEqual({});
      // 3. Retry of original nested SET
      expect(sent[2].input.UpdateExpression).toBe(
        "SET #groupGrants.#__m1 = :__m1",
      );
    });

    test("transact() initializes absent parent map on ValidationError CancellationReason and retries transaction", async () => {
      const docId = ulid();
      const sent = [];
      let failedOnce = false;
      attachMockClient(MODELS, async (cmd) => {
        sent.push(cmd);
        if (cmd.constructor.name === "TransactWriteCommand" && !failedOnce) {
          failedOnce = true;
          const err = new Error("Transaction cancelled");
          err.name = "TransactionCanceledException";
          err.CancellationReasons = [
            { Code: "None" },
            {
              Code: "ValidationError",
              Message:
                "The document path provided in the update expression is invalid for update",
            },
          ];
          throw err;
        }
        return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }] };
      });

      await transact([
        OpMembership.createOp({ collectionId: "c1", documentId: docId }),
        OpDoc.updateOp(
          docId,
          { groupGrants: { $set: { "g:1": "read" } } },
          { quiet: true },
        ),
      ]);

      expect(sent.map((c) => c.constructor.name)).toEqual([
        "TransactWriteCommand",
        "UpdateCommand",
        "TransactWriteCommand",
      ]);
      expect(sent[1].input.UpdateExpression).toBe(
        "SET #__mi1 = if_not_exists(#__mi1, :__miEmpty)",
      );
      expect(sent[1].input.ConditionExpression).toBe(
        "attribute_exists(#__existsPk)",
      );
      // Retried transaction reuses the exact same payload and token
      expect(sent[2].input).toEqual(sent[0].input);
    });
  });

  describe("refusals before sending", () => {
    test("refuses operators on wrong field types", async () => {
      const id = ulid();

      // $add / $remove on MapField or StringField or CounterField
      await expect(
        transact([OpDoc.updateOp(id, { groupGrants: { $add: ["a"] } })]),
      ).rejects.toThrow(ValidationError);
      await expect(
        transact([OpDoc.updateOp(id, { title: { $add: ["a"] } })]),
      ).rejects.toThrow(ValidationError);
      await expect(
        transact([OpDoc.updateOp(id, { directShareCount: { $remove: ["1"] } })]),
      ).rejects.toThrow(ValidationError);

      // $set / $unset on StringSetField or StringField
      await expect(
        transact([OpDoc.updateOp(id, { collectionIds: { $set: { a: "1" } } })]),
      ).rejects.toThrow(ValidationError);
      await expect(
        transact([OpDoc.updateOp(id, { collectionIds: { $unset: ["a"] } })]),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { title: { $set: { a: "1" } } }),
      ).rejects.toThrow(ValidationError);

      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("refuses empty operator lists/maps, invalid element types, and conflicting operator combinations", async () => {
      const id = ulid();

      // Empty $add / $remove / $set / $unset
      await expect(
        OpDoc.update(id, { collectionIds: { $add: [] } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { collectionIds: { $remove: [] } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { groupGrants: { $set: {} } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { groupGrants: { $unset: [] } }),
      ).rejects.toThrow(ValidationError);

      // Non-string or empty string in $add / $remove
      await expect(
        OpDoc.update(id, { collectionIds: { $add: [123] } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { collectionIds: { $add: [""] } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { collectionIds: { $add: ["x".repeat(65)] } }),
      ).rejects.toThrow(ValidationError);

      // Combining $add and $remove on the same StringSetField
      await expect(
        OpDoc.update(id, {
          collectionIds: { $add: ["a"], $remove: ["b"] },
        }),
      ).rejects.toThrow(ValidationError);

      // Mixing operator with plain key on the same MapField
      await expect(
        OpDoc.update(id, {
          groupGrants: { $set: { a: "read" }, plainKey: "write" },
        }),
      ).rejects.toThrow(ValidationError);

      // Overlapping key in $set and $unset on the same MapField
      await expect(
        OpDoc.update(id, {
          groupGrants: { $set: { a: "read" }, $unset: ["a"] },
        }),
      ).rejects.toThrow(ValidationError);

      // Operators on create() / createOp()
      await expect(
        OpDoc.create({
          title: "New",
          collectionIds: { $add: ["a"] },
        }),
      ).rejects.toThrow(ValidationError);
      await expect(
        transact([
          OpDoc.createOp({
            title: "New",
            groupGrants: { $set: { a: "read" } },
          }),
        ]),
      ).rejects.toThrow(ValidationError);

      // Operators on indexed, unique, or searchable fields (even non-quiet)
      await expect(
        OpDoc.update(id, { status: { $set: { a: 1 } } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { slug: { $set: { a: 1 } } }),
      ).rejects.toThrow(ValidationError);
      await expect(
        OpDoc.update(id, { title: { $set: { a: 1 } } }),
      ).rejects.toThrow(ValidationError);

      expect(mockClient.send).not.toHaveBeenCalled();
    });
  });
});
