const dynamoBao = require("../src");
const {
  transact,
  TenantContext,
  runWithBatchContext,
  getBatchContextCapacity,
} = dynamoBao;
const {
  BaoModel,
  PrimaryKeyConfig,
  IndexConfig,
  UniqueConstraintConfig,
} = require("../src/model");
const {
  StringField,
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
const {
  DynamoDBClient,
  DynamoDBDocumentClient,
  TransactWriteCommand,
} = require("../src/dynamodb-client");
const { bindModelsToTenant } = require("../src/remote");
const { GSI_INDEX_ID1, UNIQUE_CONSTRAINT_ID1 } = require("../src/constants");
const { ulid } = require("ulid");

class UnitDoc extends BaoModel {
  static modelPrefix = "udoc";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    docId: UlidField({ autoAssign: true }),
    title: StringField({ required: true }),
    status: StringField({ defaultValue: "draft" }),
    directShareCount: CounterField({ defaultValue: 0 }),
    version: VersionField(),
    createdAt: CreateDateField(),
    modifiedAt: ModifiedDateField(),
  };

  static primaryKey = PrimaryKeyConfig("docId");
  static indexes = {
    byStatus: IndexConfig("status", "docId", GSI_INDEX_ID1),
  };
}

class UnitUser extends BaoModel {
  static modelPrefix = "uusr";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    userId: UlidField({ autoAssign: true }),
    email: StringField({ required: true }),
    name: StringField({ required: true }),
  };

  static primaryKey = PrimaryKeyConfig("userId");
  static uniqueConstraints = {
    uniqueEmail: UniqueConstraintConfig("email", UNIQUE_CONSTRAINT_ID1),
  };
}

class UnitPerm extends BaoModel {
  static modelPrefix = "uperm";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    docId: StringField({ required: true }),
    userId: StringField({ required: true }),
    role: StringField({ required: true }),
  };

  static primaryKey = PrimaryKeyConfig("docId", "userId");
}

function attachMockClient(models, sendImpl) {
  const mockClient = { send: jest.fn(sendImpl) };
  for (const M of models) {
    M.documentClient = mockClient;
    M.table = "mock-table";
  }
  return mockClient;
}

function makeCancelError(reasons) {
  const err = new Error(
    `Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons.map((r) => r.Code).join(", ")}]`,
  );
  err.name = "TransactionCanceledException";
  err.CancellationReasons = reasons;
  return err;
}

describe("DynamoDB client transaction support", () => {
  test("marshallCommand marshals ConditionCheck Key and ExpressionAttributeValues", () => {
    const docClient = DynamoDBDocumentClient.from(
      new DynamoDBClient({ region: "us-west-2" }),
    );
    const cmd = new TransactWriteCommand({
      TransactItems: [
        {
          ConditionCheck: {
            TableName: "t",
            Key: { _pk: "udoc#1", _sk: "udoc" },
            ConditionExpression: "#f1 < :v1",
            ExpressionAttributeNames: { "#f1": "directShareCount" },
            ExpressionAttributeValues: { ":v1": 1000 },
            ReturnValuesOnConditionCheckFailure: "ALL_OLD",
          },
        },
      ],
    });

    const marshalled = docClient.marshallCommand(cmd);
    const check = marshalled.input.TransactItems[0].ConditionCheck;
    expect(check.Key).toEqual({ _pk: { S: "udoc#1" }, _sk: { S: "udoc" } });
    expect(check.ExpressionAttributeValues).toEqual({ ":v1": { N: "1000" } });
    expect(check.ReturnValuesOnConditionCheckFailure).toBe("ALL_OLD");
  });

  test("DynamoDBClient.send unmarshalls CancellationReasons[i].Item on TransactionCanceledException", async () => {
    const client = new DynamoDBClient({
      region: "us-west-2",
      credentials: { accessKeyId: "test", secretAccessKey: "test" },
    });
    client.awsClient = {
      fetch: jest.fn(async () => ({
        ok: false,
        status: 400,
        json: async () => ({
          __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
          Message: "Transaction cancelled",
          CancellationReasons: [
            {
              Code: "ConditionalCheckFailed",
              Message: "The conditional request failed",
              Item: {
                _pk: { S: "udoc#1" },
                _sk: { S: "udoc" },
                directShareCount: { N: "1000" },
              },
            },
            { Code: "None" },
          ],
        }),
      })),
    };

    const cmd = new TransactWriteCommand({ TransactItems: [] });
    await expect(client.send(cmd)).rejects.toMatchObject({
      name: "TransactionCanceledException",
      CancellationReasons: [
        {
          Code: "ConditionalCheckFailed",
          Message: "The conditional request failed",
          Item: {
            _pk: "udoc#1",
            _sk: "udoc",
            directShareCount: 1000,
          },
        },
        { Code: "None" },
      ],
    });
  });
});

describe("transact() unit tests", () => {
  const MODELS = [UnitDoc, UnitUser, UnitPerm];
  let mockClient;

  beforeEach(() => {
    TenantContext.reset();
    const manager = dynamoBao.initModels({
      aws: { region: "us-west-2" },
      db: { tableName: "mock-table" },
      tenancy: { enabled: false },
      models: { UnitDoc, UnitUser, UnitPerm },
    });
    expect(manager).toBeDefined();
    mockClient = attachMockClient(MODELS, async () => ({
      ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }],
    }));
  });

  afterEach(() => {
    TenantContext.reset();
  });

  describe("input validation and limits", () => {
    test("empty ops array is a no-op returning []", async () => {
      const results = await transact([]);
      expect(results).toEqual([]);
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("refuses non-array ops and invalid op entries", async () => {
      await expect(transact(null)).rejects.toThrow(ValidationError);
      await expect(transact([{}])).rejects.toThrow(ValidationError);
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("refuses invalid clientRequestToken", async () => {
      const op = UnitPerm.createOp({ docId: "d1", userId: "u1", role: "r" });
      await expect(
        transact([op], { clientRequestToken: "" }),
      ).rejects.toThrow(ValidationError);
      await expect(
        transact([op], { clientRequestToken: "x".repeat(37) }),
      ).rejects.toThrow(ValidationError);
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("conditionCheckOp rejects missing or empty condition", () => {
      expect(() => UnitDoc.conditionCheckOp(ulid())).toThrow(ValidationError);
      expect(() => UnitDoc.conditionCheckOp(ulid(), {})).toThrow(
        ValidationError,
      );
    });

    test("refuses more than 100 items (counting unique-constraint items) before sending", async () => {
      // 51 UnitUser creates * 2 items each (unique constraint Put + item Update) = 102 items
      const ops = Array.from({ length: 51 }, (_, i) =>
        UnitUser.createOp({
          email: `user${i}@example.com`,
          name: `User ${i}`,
        }),
      );

      await expect(transact(ops)).rejects.toThrow(ValidationError);
      await expect(transact(ops)).rejects.toThrow(/102/);
      await expect(transact(ops)).rejects.toThrow(/100/);
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("allows exactly 100 flattened items", async () => {
      // 50 UnitUser creates * 2 items each = 100 items
      const ops = Array.from({ length: 50 }, (_, i) =>
        UnitUser.createOp({
          email: `ok${i}@example.com`,
          name: `User ${i}`,
        }),
      );

      await transact(ops);
      expect(mockClient.send).toHaveBeenCalledTimes(1);
      const sent = mockClient.send.mock.calls[0][0];
      expect(sent.input.TransactItems).toHaveLength(100);
    });

    test("refuses two ops targeting the same primary key", async () => {
      const id = ulid();
      await expect(
        transact([
          UnitDoc.updateOp(id, { directShareCount: "+1" }),
          UnitDoc.updateOp(id, { title: "Updated" }),
        ]),
      ).rejects.toThrow(ValidationError);

      await expect(
        transact([
          UnitDoc.updateOp(id, { directShareCount: "+1" }),
          UnitDoc.conditionCheckOp(id, { status: "draft" }),
        ]),
      ).rejects.toThrow(ValidationError);

      await expect(
        transact([
          UnitDoc.updateOp(id, { directShareCount: "+1" }),
          UnitDoc.deleteOp(id),
        ]),
      ).rejects.toThrow(ValidationError);

      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("refuses two ops claiming the same unique-constraint value", async () => {
      await expect(
        transact([
          UnitUser.createOp({ email: "same@example.com", name: "A" }),
          UnitUser.createOp({ email: "same@example.com", name: "B" }),
        ]),
      ).rejects.toThrow(ValidationError);
      expect(mockClient.send).not.toHaveBeenCalled();
    });
  });

  describe("tenancy enforcement", () => {
    test("ops retain the tenant context they were built in", async () => {
      const id = ulid();
      const op1 = TenantContext.runWithTenant("tenant-a", () =>
        UnitDoc.updateOp(id, { directShareCount: "+1" }),
      );
      const op2 = TenantContext.runWithTenant("tenant-a", () =>
        UnitPerm.createOp({ docId: id, userId: "u1", role: "editor" }),
      );

      // Call transact outside runWithTenant: ops must still use tenant-a keys
      await transact([op1, op2]);
      expect(mockClient.send).toHaveBeenCalledTimes(1);
      const items = mockClient.send.mock.calls[0][0].input.TransactItems;
      expect(items[0].Update.Key._pk).toBe(`[tenant-a]#udoc#${id}`);
      expect(items[1].Update.Key._pk).toBe(`[tenant-a]#uperm#${id}`);
    });

    test("refuses mixing tenants in one transaction", async () => {
      const id = ulid();
      const opA = TenantContext.runWithTenant("tenant-a", () =>
        UnitDoc.updateOp(id, { directShareCount: "+1" }),
      );
      const opB = TenantContext.runWithTenant("tenant-b", () =>
        UnitPerm.createOp({ docId: id, userId: "u1", role: "editor" }),
      );

      await expect(transact([opA, opB])).rejects.toThrow(ConfigurationError);
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("refuses mixing ambient tenant model and bindModelsToTenant admin model", async () => {
      const adminModels = bindModelsToTenant({ UnitPerm }, "admin-partition");
      const id = ulid();

      await TenantContext.runWithTenant("tenant-a", async () => {
        const op1 = UnitDoc.updateOp(id, { directShareCount: "+1" });
        const op2 = adminModels.UnitPerm.createOp({
          docId: id,
          userId: "u1",
          role: "admin",
        });
        await expect(transact([op1, op2])).rejects.toThrow(ConfigurationError);
      });
      expect(mockClient.send).not.toHaveBeenCalled();
    });

    test("fails closed when tenancy is enabled and no tenant is in context", () => {
      dynamoBao.initModels({
        aws: { region: "us-west-2" },
        db: { tableName: "mock-table" },
        tenancy: { enabled: true },
        models: { UnitDoc, UnitUser, UnitPerm },
      });

      expect(() =>
        UnitDoc.updateOp(ulid(), { directShareCount: "+1" }),
      ).toThrow(ConfigurationError);
      expect(() =>
        UnitPerm.createOp({ docId: "d1", userId: "u1", role: "viewer" }),
      ).toThrow(ConfigurationError);
      expect(() => UnitDoc.deleteOp(ulid())).toThrow(ConfigurationError);
      expect(() =>
        UnitDoc.conditionCheckOp(ulid(), { status: "draft" }),
      ).toThrow(ConfigurationError);
    });
  });

  describe("parameter parity with single-item methods", () => {
    test("createOp matches create() parameters (with indexes, version, timestamps, tenant prefix, unique constraints)", async () => {
      await TenantContext.runWithTenant("t-parity", async () => {
        const fixedDocId = ulid();
        const fixedUserId = ulid();

        // Capture what single-item UnitDoc.create sends
        const singleCommands = [];
        const singleClient = attachMockClient([UnitDoc, UnitUser], async (cmd) => {
          singleCommands.push(cmd);
          if (cmd.constructor.name === "UpdateCommand") {
            return {
              Attributes: {
                _pk: cmd.input.Key._pk,
                _sk: cmd.input.Key._sk,
                docId: fixedDocId,
                title: "Hello",
                status: "draft",
                directShareCount: 0,
              },
              ConsumedCapacity: { CapacityUnits: 1 },
            };
          }
          return { ConsumedCapacity: [{ CapacityUnits: 4 }] };
        });

        await UnitDoc.create({ docId: fixedDocId, title: "Hello" });
        await UnitUser.create({
          userId: fixedUserId,
          email: "parity@example.com",
          name: "Parity",
        });

        const singleDocUpdate = singleCommands[0].input;
        const singleUserTransact = singleCommands[1].input.TransactItems;

        // Now capture what transact([createOp, createOp]) sends
        const txCommands = [];
        attachMockClient([UnitDoc, UnitUser], async (cmd) => {
          txCommands.push(cmd);
          return { ConsumedCapacity: [{ CapacityUnits: 6 }] };
        });

        await transact([
          UnitDoc.createOp({ docId: fixedDocId, title: "Hello" }),
          UnitUser.createOp({
            userId: fixedUserId,
            email: "parity@example.com",
            name: "Parity",
          }),
        ]);

        const txItems = txCommands[0].input.TransactItems;
        // UnitDoc -> 1 item (Update); UnitUser -> 2 items (Put uc + Update user)
        expect(txItems).toHaveLength(3);

        // Compare UnitDoc Update (ignoring generated version/timestamps and transactional ReturnValues diff)
        const txDocUpdate = txItems[0].Update;
        expect(txDocUpdate.TableName).toBe(singleDocUpdate.TableName);
        expect(txDocUpdate.Key).toEqual(singleDocUpdate.Key);
        expect(txDocUpdate.UpdateExpression).toBe(
          singleDocUpdate.UpdateExpression,
        );
        expect(txDocUpdate.ConditionExpression).toBe(
          singleDocUpdate.ConditionExpression,
        );
        expect(txDocUpdate.ExpressionAttributeNames).toEqual(
          singleDocUpdate.ExpressionAttributeNames,
        );
        expect(Object.keys(txDocUpdate.ExpressionAttributeValues).sort()).toEqual(
          Object.keys(singleDocUpdate.ExpressionAttributeValues).sort(),
        );
        expect(txDocUpdate.ExpressionAttributeValues[":_gsi1_pk"]).toBe(
          singleDocUpdate.ExpressionAttributeValues[":_gsi1_pk"],
        );
        expect(txDocUpdate.ExpressionAttributeValues[":_gsi1_sk"]).toBe(
          singleDocUpdate.ExpressionAttributeValues[":_gsi1_sk"],
        );
        expect(txDocUpdate.ExpressionAttributeValues[":_iter_pk"]).toBe(
          singleDocUpdate.ExpressionAttributeValues[":_iter_pk"],
        );
        expect(txDocUpdate.ExpressionAttributeValues[":_iter_sk"]).toBe(
          singleDocUpdate.ExpressionAttributeValues[":_iter_sk"],
        );
        expect(txDocUpdate.ReturnValues).toBeUndefined();
        expect(txDocUpdate.ReturnValuesOnConditionCheckFailure).toBe("ALL_OLD");

        // Compare UnitUser Put (unique constraint) and Update
        expect(txItems[1].Put).toEqual({
          ...singleUserTransact[0].Put,
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        });
        const { ReturnValues: _ignored, ...expectedUserUpdate } =
          singleUserTransact[1].Update;
        expect(txItems[2].Update).toEqual({
          ...expectedUserUpdate,
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        });
      });
    });

    test("updateOp and deleteOp match update() and delete() parameters", async () => {
      await TenantContext.runWithTenant("t-parity", async () => {
        const docId = ulid();
        const userId = ulid();
        const storedUser = {
          _pk: `[t-parity]#uusr#${userId}`,
          _sk: "uusr",
          userId,
          email: "old@example.com",
          name: "Old",
        };

        const singleCommands = [];
        attachMockClient([UnitDoc, UnitUser], async (cmd) => {
          singleCommands.push(cmd);
          if (cmd.constructor.name === "GetCommand") {
            return { Item: storedUser, ConsumedCapacity: { CapacityUnits: 0.5 } };
          }
          if (cmd.constructor.name === "UpdateCommand") {
            return {
              Attributes: {
                _pk: cmd.input.Key._pk,
                _sk: cmd.input.Key._sk,
                docId,
                title: "T",
                directShareCount: 1,
              },
              ConsumedCapacity: { CapacityUnits: 1 },
            };
          }
          return { ConsumedCapacity: [{ CapacityUnits: 4 }] };
        });

        await UnitDoc.update(
          docId,
          { directShareCount: "+1" },
          { condition: { directShareCount: { $lt: 1000 } } },
        );
        await UnitUser.delete(userId, { condition: { name: "Old" } });

        const singleDocUpdate = singleCommands[0].input;
        const singleUserDeleteTx = singleCommands[2].input.TransactItems;

        const txCommands = [];
        attachMockClient([UnitDoc, UnitUser], async (cmd) => {
          txCommands.push(cmd);
          if (cmd.constructor.name === "GetCommand") {
            return { Item: storedUser, ConsumedCapacity: { CapacityUnits: 0.5 } };
          }
          return { ConsumedCapacity: [{ CapacityUnits: 6 }] };
        });

        await transact([
          UnitDoc.updateOp(
            docId,
            { directShareCount: "+1" },
            { condition: { directShareCount: { $lt: 1000 } } },
          ),
          UnitUser.deleteOp(userId, { condition: { name: "Old" } }),
        ]);

        const txSend = txCommands.find(
          (c) => c.constructor.name === "TransactWriteCommand",
        );
        const txItems = txSend.input.TransactItems;
        expect(txItems).toHaveLength(3);

        // UnitDoc update parity
        expect(txItems[0].Update.Key).toEqual(singleDocUpdate.Key);
        expect(txItems[0].Update.UpdateExpression).toBe(
          singleDocUpdate.UpdateExpression,
        );
        expect(txItems[0].Update.ConditionExpression).toBe(
          singleDocUpdate.ConditionExpression,
        );
        expect(txItems[0].Update.ExpressionAttributeNames).toEqual(
          singleDocUpdate.ExpressionAttributeNames,
        );
        expect(txItems[0].Update.ExpressionAttributeValues[":directShareCount"]).toBe(
          singleDocUpdate.ExpressionAttributeValues[":directShareCount"],
        );
        expect(txItems[0].Update.ExpressionAttributeValues[":__f1"]).toBe(
          singleDocUpdate.ExpressionAttributeValues[":__f1"],
        );
        expect(txItems[0].Update.ReturnValues).toBeUndefined();
        expect(txItems[0].Update.ReturnValuesOnConditionCheckFailure).toBe(
          "ALL_OLD",
        );

        // UnitUser delete + unique constraint delete parity
        expect(txItems[1].Delete).toEqual({
          ...singleUserDeleteTx[0].Delete,
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        });
        expect(txItems[2].Delete).toEqual({
          ...singleUserDeleteTx[1].Delete,
          ReturnValuesOnConditionCheckFailure: "ALL_OLD",
        });
      });
    });
  });

  describe("TransactionConflict retry and error mapping", () => {
    test("retries TransactionConflict up to maxAttempts reusing exact token and payload", async () => {
      const id = ulid();
      const sentPayloads = [];
      attachMockClient(MODELS, async (cmd) => {
        sentPayloads.push(JSON.parse(JSON.stringify(cmd.input)));
        if (sentPayloads.length < 3) {
          throw makeCancelError([{ Code: "TransactionConflict" }, { Code: "None" }]);
        }
        return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }] };
      });

      await transact(
        [
          UnitDoc.updateOp(id, { directShareCount: "+1" }),
          UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
        ],
        { maxAttempts: 3, baseDelayMs: 1 },
      );

      expect(sentPayloads).toHaveLength(3);
      expect(sentPayloads[0].ClientRequestToken).toBeTruthy();
      expect(sentPayloads[1].ClientRequestToken).toBe(
        sentPayloads[0].ClientRequestToken,
      );
      expect(sentPayloads[2].ClientRequestToken).toBe(
        sentPayloads[0].ClientRequestToken,
      );
      // VersionField / ModifiedDateField must NOT change across retries
      expect(sentPayloads[1].TransactItems).toEqual(
        sentPayloads[0].TransactItems,
      );
      expect(sentPayloads[2].TransactItems).toEqual(
        sentPayloads[0].TransactItems,
      );
    });

    test("surfaces TransactionCanceledError after exhausting maxAttempts on TransactionConflict", async () => {
      const id = ulid();
      const mock = attachMockClient(MODELS, async () => {
        throw makeCancelError([{ Code: "None" }, { Code: "TransactionConflict" }]);
      });

      let caught;
      try {
        await transact(
          [
            UnitDoc.updateOp(id, { directShareCount: "+1" }),
            UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
          ],
          { maxAttempts: 3, baseDelayMs: 1 },
        );
      } catch (e) {
        caught = e;
      }

      expect(mock.send).toHaveBeenCalledTimes(3);
      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(1);
      expect(caught.code).toBe("TransactionConflict");
      expect(caught.failures).toHaveLength(1);
      expect(caught.failures[0]).toMatchObject({
        opIndex: 1,
        code: "TransactionConflict",
        model: "UnitPerm",
      });
    });

    test("does NOT retry ConditionalCheckFailed or mixed Conflict + ConditionalCheckFailed", async () => {
      const id = ulid();
      const mock1 = attachMockClient(MODELS, async () => {
        throw makeCancelError([
          {
            Code: "ConditionalCheckFailed",
            Item: { _pk: `udoc#${id}`, _sk: "udoc", directShareCount: 1000 },
          },
          { Code: "None" },
        ]);
      });

      let err1;
      try {
        await transact(
          [
            UnitDoc.updateOp(
              id,
              { directShareCount: "+1" },
              { condition: { directShareCount: { $lt: 1000 } } },
            ),
            UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
          ],
          { maxAttempts: 3, baseDelayMs: 1 },
        );
      } catch (e) {
        err1 = e;
      }
      expect(mock1.send).toHaveBeenCalledTimes(1);
      expect(err1).toBeInstanceOf(TransactionCanceledError);
      expect(err1.opIndex).toBe(0);
      expect(err1.code).toBe("ConditionalCheckFailed");
      expect(err1.item).toEqual({
        _pk: `udoc#${id}`,
        _sk: "udoc",
        directShareCount: 1000,
      });

      // Mixed TransactionConflict + ConditionalCheckFailed must NOT retry
      const mock2 = attachMockClient(MODELS, async () => {
        throw makeCancelError([
          { Code: "TransactionConflict" },
          { Code: "ConditionalCheckFailed" },
        ]);
      });
      await expect(
        transact(
          [
            UnitDoc.updateOp(id, { directShareCount: "+1" }),
            UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
          ],
          { maxAttempts: 3, baseDelayMs: 1 },
        ),
      ).rejects.toThrow(TransactionCanceledError);
      expect(mock2.send).toHaveBeenCalledTimes(1);
    });

    test("maps flattened item indexes back to logical op indexes when earlier ops have unique constraints", async () => {
      // Op 0: UnitUser.createOp -> 2 TransactItems (index 0 = unique Put, index 1 = user Update)
      // Op 1: UnitDoc.updateOp -> 1 TransactItem (index 2 = doc Update)
      const docId = ulid();

      // Case A: Op 1 fails (item index 2)
      attachMockClient(MODELS, async () => {
        throw makeCancelError([
          { Code: "None" },
          { Code: "None" },
          {
            Code: "ConditionalCheckFailed",
            Item: { _pk: `udoc#${docId}`, _sk: "udoc", directShareCount: 1000 },
          },
        ]);
      });

      let errA;
      try {
        await transact([
          UnitUser.createOp({ email: "a@example.com", name: "A" }),
          UnitDoc.updateOp(
            docId,
            { directShareCount: "+1" },
            { condition: { directShareCount: { $lt: 1000 } } },
          ),
        ]);
      } catch (e) {
        errA = e;
      }
      expect(errA).toBeInstanceOf(TransactionCanceledError);
      expect(errA.opIndex).toBe(1);
      expect(errA.failures[0]).toMatchObject({
        opIndex: 1,
        itemIndex: 2,
        model: "UnitDoc",
        role: "main",
        code: "ConditionalCheckFailed",
      });

      // Case B: Op 0 unique constraint fails (item index 0)
      attachMockClient(MODELS, async () => {
        throw makeCancelError([
          { Code: "ConditionalCheckFailed" },
          { Code: "None" },
          { Code: "None" },
        ]);
      });

      let errB;
      try {
        await transact([
          UnitUser.createOp({ email: "taken@example.com", name: "A" }),
          UnitDoc.updateOp(docId, { directShareCount: "+1" }),
        ]);
      } catch (e) {
        errB = e;
      }
      expect(errB).toBeInstanceOf(TransactionCanceledError);
      expect(errB.opIndex).toBe(0);
      expect(errB.failures[0]).toMatchObject({
        opIndex: 0,
        itemIndex: 0,
        model: "UnitUser",
        role: "unique_create",
        constraintField: "email",
        code: "ConditionalCheckFailed",
      });
      expect(errB.message).toMatch(/email/);

      // Case C: Missing row on guarded updateOp sets itemNotFound: true
      attachMockClient(MODELS, async () => {
        throw makeCancelError([
          { Code: "None" },
          { Code: "None" },
          { Code: "ConditionalCheckFailed" },
        ]);
      });
      let errC;
      try {
        await transact([
          UnitUser.createOp({ email: "ok@example.com", name: "A" }),
          UnitDoc.updateOp(docId, { directShareCount: "+1" }),
        ]);
      } catch (e) {
        errC = e;
      }
      expect(errC).toBeInstanceOf(TransactionCanceledError);
      expect(errC.failures[0].itemNotFound).toBe(true);
    });

    test("accumulates transaction write capacity into batch context", async () => {
      const id = ulid();
      await runWithBatchContext(async () => {
        await transact([
          UnitDoc.updateOp(id, { directShareCount: "+1" }),
          UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
        ]);
        const cap = getBatchContextCapacity();
        expect(cap.write).toBe(4);
      });
    });

    test("does not perform a read-back on atomic updateOp when no afterSave hook is registered", async () => {
      const id = ulid();
      const commands = [];
      attachMockClient(MODELS, async (cmd) => {
        commands.push(cmd.constructor.name);
        return { ConsumedCapacity: [{ TableName: "mock-table", CapacityUnits: 4 }] };
      });

      await transact([
        UnitDoc.updateOp(id, { directShareCount: "+1" }),
        UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
      ]);

      expect(commands).toEqual(["TransactWriteCommand"]);
    });

    test("ops built without a tenant keep untenant-prefixed keys even if transact() runs inside runWithTenant", async () => {
      const id = ulid();
      const op = UnitDoc.updateOp(id, { directShareCount: "+1" });

      await TenantContext.runWithTenant("ambient-tenant", async () => {
        await transact([op]);
      });

      const items = mockClient.send.mock.calls[0][0].input.TransactItems;
      expect(items[0].Update.Key._pk).toBe(`udoc#${id}`);
    });

    test("refuses mixing models with different documentClient instances", async () => {
      const id = ulid();
      const otherClient = { send: jest.fn() };
      UnitPerm.documentClient = otherClient;

      await expect(
        transact([
          UnitDoc.updateOp(id, { directShareCount: "+1" }),
          UnitPerm.createOp({ docId: id, userId: "u1", role: "viewer" }),
        ]),
      ).rejects.toThrow(ConfigurationError);
      expect(mockClient.send).not.toHaveBeenCalled();
      expect(otherClient.send).not.toHaveBeenCalled();
    });

    test("ops built without a tenant do not leak into a batch-context tenant or resolver", async () => {
      const id1 = ulid();
      const id2 = ulid();
      const op1 = UnitDoc.updateOp(id1, { directShareCount: "+1" });
      const op2 = UnitDoc.updateOp(id2, { directShareCount: "+1" });

      // Case 1: executed inside runWithBatchContext after setCurrentTenant('other')
      await runWithBatchContext(async () => {
        TenantContext.setCurrentTenant("other");
        await transact([op1]);
      });
      const items1 = mockClient.send.mock.calls[0][0].input.TransactItems;
      expect(items1[0].Update.Key._pk).toBe(`udoc#${id1}`);

      // Case 2: executed while a tenant resolver is registered
      TenantContext.addResolver(() => "resolver-tenant");
      try {
        await transact([op2]);
      } finally {
        TenantContext.clearResolvers();
      }
      const items2 = mockClient.send.mock.calls[1][0].input.TransactItems;
      expect(items2[0].Update.Key._pk).toBe(`udoc#${id2}`);
    });
  });
});
