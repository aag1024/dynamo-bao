const dynamoBao = require("../src");
const {
  transact,
  TenantContext,
  runWithBatchContext,
  getBatchContextCapacity,
} = dynamoBao;
const testConfig = require("./config");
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
  TransactionCanceledError,
  ConfigurationError,
  ConditionalError,
  ItemNotFoundError,
} = require("../src/exceptions");
const { pluginManager } = require("../src/plugin-manager");
const { fresh } = require("../src/remote");
const { UpdateCommand } = require("../src/dynamodb-client");
const {
  cleanupTestDataByIteration,
  verifyCleanup,
  initTestModelsWithTenant,
} = require("./utils/test-utils");
const { ulid } = require("ulid");
const { GSI_INDEX_ID1, UNIQUE_CONSTRAINT_ID1 } = require("../src/constants");

class TxDocument extends BaoModel {
  static modelPrefix = "txdoc";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    docId: UlidField({ autoAssign: true }),
    title: StringField({ required: true }),
    status: StringField({ defaultValue: "active" }),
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

class TxPermission extends BaoModel {
  static modelPrefix = "txprm";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    docId: StringField({ required: true }),
    userId: StringField({ required: true }),
    role: StringField({ required: true }),
    createdAt: CreateDateField(),
  };

  static primaryKey = PrimaryKeyConfig("docId", "userId");
}

class TxAccount extends BaoModel {
  static modelPrefix = "txacc";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    accountId: UlidField({ autoAssign: true }),
    email: StringField({ required: true }),
    name: StringField({ required: true }),
  };

  static primaryKey = PrimaryKeyConfig("accountId");
  static uniqueConstraints = {
    uniqueEmail: UniqueConstraintConfig("email", UNIQUE_CONSTRAINT_ID1),
  };
}

const MODELS = [TxDocument, TxPermission, TxAccount];

describe("transact() integration tests", () => {
  let testId;

  beforeEach(async () => {
    await runWithBatchContext(async () => {
      testId = ulid();
      const manager = initTestModelsWithTenant(testConfig, testId);
      for (const M of MODELS) manager.registerModel(M);
      await cleanupTestDataByIteration(testId, MODELS);
      await verifyCleanup(testId, MODELS);
    });
  });

  afterEach(async () => {
    for (const M of MODELS) {
      pluginManager.plugins.delete(M.name);
      pluginManager.methods.delete(M.name);
    }
    await runWithBatchContext(async () => {
      TenantContext.clearTenant();
      if (testId) {
        await cleanupTestDataByIteration(testId, MODELS);
        await verifyCleanup(testId, MODELS);
      }
    });
  });

  test("commits both ops atomically (bounded counter + child create)", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Shared Doc",
        directShareCount: 0,
      });

      const results = await transact([
        TxDocument.updateOp(
          doc.docId,
          { directShareCount: "+1" },
          { condition: { directShareCount: { $lt: 2 } } },
        ),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "user-1",
          role: "editor",
        }),
      ]);

      expect(results).toHaveLength(2);
      expect(results[1]).toBeInstanceOf(TxPermission);
      expect(results[1].role).toBe("editor");

      const updatedDoc = await TxDocument.find(doc.docId, {
        batchDelay: 0,
        bypassCache: true,
      });
      const perm = await TxPermission.find(
        { docId: doc.docId, userId: "user-1" },
        { batchDelay: 0, bypassCache: true },
      );

      expect(updatedDoc.directShareCount).toBe(1);
      expect(perm.exists()).toBe(true);
      expect(perm.role).toBe("editor");
      expect(getBatchContextCapacity().write).toBeGreaterThan(0);
    });
  });

  test("rolls back both ops when first op condition fails and returns existing item", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "At Limit",
        directShareCount: 2,
      });

      let caught;
      try {
        await transact([
          TxDocument.updateOp(
            doc.docId,
            { directShareCount: "+1" },
            { condition: { directShareCount: { $lt: 2 } } },
          ),
          TxPermission.createOp({
            docId: doc.docId,
            userId: "user-blocked",
            role: "viewer",
          }),
        ]);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(0);
      expect(caught.code).toBe("ConditionalCheckFailed");
      expect(caught.item).toBeDefined();
      expect(caught.item.directShareCount).toBe(2);

      // Neither op applied
      const afterDoc = await TxDocument.find(doc.docId, {
        batchDelay: 0,
        bypassCache: true,
      });
      const afterPerm = await TxPermission.find(
        { docId: doc.docId, userId: "user-blocked" },
        { batchDelay: 0, bypassCache: true },
      );
      expect(afterDoc.directShareCount).toBe(2);
      expect(afterPerm.exists()).toBe(false);
    });
  });

  test("rolls back both ops when second op already exists (createOp must-not-exist)", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Existing Share",
        directShareCount: 1,
      });
      await TxPermission.create({
        docId: doc.docId,
        userId: "user-1",
        role: "viewer",
      });

      let caught;
      try {
        await transact([
          TxDocument.updateOp(
            doc.docId,
            { directShareCount: "+1" },
            { condition: { directShareCount: { $lt: 100 } } },
          ),
          TxPermission.createOp({
            docId: doc.docId,
            userId: "user-1",
            role: "editor",
          }),
        ]);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(1);
      expect(caught.code).toBe("ConditionalCheckFailed");
      expect(caught.item).toBeDefined();
      expect(caught.item.role).toBe("viewer");

      // Counter was NOT incremented
      const afterDoc = await TxDocument.find(doc.docId, {
        batchDelay: 0,
        bypassCache: true,
      });
      expect(afterDoc.directShareCount).toBe(1);
    });
  });

  test("rolls back both ops when first op unique constraint is already taken", async () => {
    await runWithBatchContext(async () => {
      await TxAccount.create({
        email: "taken@example.com",
        name: "Original",
      });
      const doc = await TxDocument.create({
        title: "Owner Doc",
        directShareCount: 0,
      });

      let caught;
      try {
        await transact([
          TxAccount.createOp({
            email: "taken@example.com",
            name: "Duplicate",
          }),
          TxDocument.updateOp(doc.docId, { directShareCount: "+1" }),
        ]);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(0);
      expect(caught.code).toBe("ConditionalCheckFailed");
      expect(caught.failures[0]).toMatchObject({
        opIndex: 0,
        role: "unique_create",
        constraintField: "email",
      });

      const afterDoc = await TxDocument.find(doc.docId, {
        batchDelay: 0,
        bypassCache: true,
      });
      expect(afterDoc.directShareCount).toBe(0);
    });
  });

  test("deleteOp + counter decrement commits atomically and flags itemNotFound when missing", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Revoke Doc",
        directShareCount: 1,
      });
      await TxPermission.create({
        docId: doc.docId,
        userId: "user-1",
        role: "editor",
      });

      await transact([
        TxPermission.deleteOp({ docId: doc.docId, userId: "user-1" }),
        TxDocument.updateOp(
          doc.docId,
          { directShareCount: "-1" },
          { condition: { directShareCount: { $gt: 0 } } },
        ),
      ]);

      const afterDoc = await TxDocument.find(doc.docId, {
        batchDelay: 0,
        bypassCache: true,
      });
      const afterPerm = await TxPermission.find(
        { docId: doc.docId, userId: "user-1" },
        { batchDelay: 0, bypassCache: true },
      );
      expect(afterDoc.directShareCount).toBe(0);
      expect(afterPerm.exists()).toBe(false);

      // Deleting an already-deleted permission cancels with itemNotFound: true
      let caught;
      try {
        await transact([
          TxPermission.deleteOp({ docId: doc.docId, userId: "user-1" }),
          TxDocument.updateOp(doc.docId, { title: "Should not change" }),
        ]);
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(0);
      expect(caught.failures[0].itemNotFound).toBe(true);
    });
  });

  test("conditionCheckOp gates transaction without modifying checked item", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Locked Doc",
        status: "active",
      });

      // Condition holds -> permission is created, doc is untouched
      await transact([
        TxDocument.conditionCheckOp(doc.docId, { status: "active" }),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "user-check",
          role: "viewer",
        }),
      ]);

      const perm1 = await TxPermission.find(
        { docId: doc.docId, userId: "user-check" },
        { batchDelay: 0, bypassCache: true },
      );
      expect(perm1.exists()).toBe(true);

      // Condition fails -> permission is NOT created, error includes existing doc
      let caught;
      try {
        await transact([
          TxDocument.conditionCheckOp(doc.docId, { status: "archived" }),
          TxPermission.createOp({
            docId: doc.docId,
            userId: "user-check-2",
            role: "viewer",
          }),
        ]);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(0);
      expect(caught.code).toBe("ConditionalCheckFailed");
      expect(caught.item).toBeDefined();
      expect(caught.item.status).toBe("active");

      const perm2 = await TxPermission.find(
        { docId: doc.docId, userId: "user-check-2" },
        { batchDelay: 0, bypassCache: true },
      );
      expect(perm2.exists()).toBe(false);
    });
  });

  test("afterSave and afterDelete fire once per op in order after commit and never on cancellation", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Hook Doc",
        directShareCount: 1,
      });
      await TxPermission.create({
        docId: doc.docId,
        userId: "old-user",
        role: "viewer",
      });

      const events = [];
      TxDocument.registerPlugin({
        async afterSave(saved, options) {
          // Verify transaction already committed when afterSave runs
          const freshPerm = await TxPermission.find(
            { docId: doc.docId, userId: "new-user" },
            { batchDelay: 0, bypassCache: true },
          );
          events.push({
            hook: "doc:afterSave",
            count: saved.directShareCount,
            isNew: options.isNew,
            newPermCommitted: freshPerm.exists(),
          });
        },
      });
      TxPermission.registerPlugin({
        async afterSave(saved, options) {
          events.push({
            hook: "perm:afterSave",
            userId: saved.userId,
            isNew: options.isNew,
          });
        },
        async afterDelete(primaryId) {
          events.push({
            hook: "perm:afterDelete",
            primaryId,
          });
        },
      });

      // Committed transaction: all 3 hooks fire in op order
      await transact([
        TxDocument.updateOp(doc.docId, { directShareCount: "+1" }),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "new-user",
          role: "editor",
        }),
        TxPermission.deleteOp({ docId: doc.docId, userId: "old-user" }),
      ]);

      expect(events).toEqual([
        {
          hook: "doc:afterSave",
          count: 2,
          isNew: false,
          newPermCommitted: true,
        },
        {
          hook: "perm:afterSave",
          userId: "new-user",
          isNew: true,
        },
        {
          hook: "perm:afterDelete",
          primaryId: TxPermission._canonicalPrimaryId({
            docId: doc.docId,
            userId: "old-user",
          }),
        },
      ]);

      // Cancelled transaction: NO afterSave / afterDelete fires
      events.length = 0;
      await expect(
        transact([
          TxDocument.updateOp(doc.docId, { directShareCount: "+1" }),
          TxPermission.createOp({
            docId: doc.docId,
            userId: "new-user", // already exists -> cancels
            role: "admin",
          }),
        ]),
      ).rejects.toThrow(TransactionCanceledError);

      expect(events).toEqual([]);
    });
  });

  test("invalidates request batch context cache for updated, created, and deleted items", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Cached Doc",
        directShareCount: 0,
      });
      await TxPermission.create({
        docId: doc.docId,
        userId: "to-delete",
        role: "viewer",
      });

      // Prime loader cache with: existing doc, existing perm, AND missing perm (ObjectNotFound)
      const cachedDoc = await TxDocument.find(doc.docId);
      const cachedDelPerm = await TxPermission.find({
        docId: doc.docId,
        userId: "to-delete",
      });
      const cachedMissingPerm = await TxPermission.find({
        docId: doc.docId,
        userId: "to-create",
      });
      expect(cachedDoc.directShareCount).toBe(0);
      expect(cachedDelPerm.exists()).toBe(true);
      expect(cachedMissingPerm.exists()).toBe(false);

      await transact([
        TxDocument.updateOp(doc.docId, { directShareCount: "+1" }),
        TxPermission.deleteOp({ docId: doc.docId, userId: "to-delete" }),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "to-create",
          role: "editor",
        }),
      ]);

      // Subsequent cached find() calls must see the committed state
      const reloadedDoc = await TxDocument.find(doc.docId);
      const reloadedDelPerm = await TxPermission.find({
        docId: doc.docId,
        userId: "to-delete",
      });
      const reloadedNewPerm = await TxPermission.find({
        docId: doc.docId,
        userId: "to-create",
      });
      expect(reloadedDoc.directShareCount).toBe(1);
      expect(reloadedDelPerm.exists()).toBe(false);
      expect(reloadedNewPerm.exists()).toBe(true);
      expect(reloadedNewPerm.role).toBe("editor");

      // Also verify cache eviction propagates out of fresh()
      await fresh(async () => {
        await transact([
          TxDocument.updateOp(doc.docId, { directShareCount: "+1" }),
        ]);
      });
      const afterFreshDoc = await TxDocument.find(doc.docId);
      expect(afterFreshDoc.directShareCount).toBe(2);

      // conditionCheckOp does NOT evict cached find() entry
      const beforeCheck = await TxDocument.find(doc.docId);
      await transact([
        TxDocument.conditionCheckOp(doc.docId, { directShareCount: 2 }),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "user-after-check",
          role: "viewer",
        }),
      ]);
      const afterCheck = await TxDocument.find(doc.docId);
      expect(afterCheck).toBe(beforeCheck);
    });
  });

  test("atomically updates GSI index and unique constraint together, rolling back both on conflict", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Indexed Doc",
        status: "active",
      });
      const acc = await TxAccount.create({
        email: "first@example.com",
        name: "Account One",
      });

      // Atomic GSI status change + unique email change
      await transact([
        TxDocument.updateOp(doc.docId, { status: "archived" }),
        TxAccount.updateOp(acc.accountId, { email: "second@example.com" }),
      ]);

      const archived = await TxDocument.queryByIndex("byStatus", "archived");
      expect(archived.items.map((d) => d.docId)).toContain(doc.docId);

      const oldEmailLookup = await TxAccount.findByUniqueConstraint(
        "uniqueEmail",
        "first@example.com",
      );
      const newEmailLookup = await TxAccount.findByUniqueConstraint(
        "uniqueEmail",
        "second@example.com",
      );
      expect(oldEmailLookup.exists()).toBe(false);
      expect(newEmailLookup.exists()).toBe(true);
      expect(newEmailLookup.accountId).toBe(acc.accountId);

      // Failed second op leaves unique constraint untouched
      await expect(
        transact([
          TxAccount.updateOp(acc.accountId, { email: "third@example.com" }),
          TxDocument.conditionCheckOp(doc.docId, { status: "active" }),
        ]),
      ).rejects.toThrow(TransactionCanceledError);

      const stillSecond = await TxAccount.findByUniqueConstraint(
        "uniqueEmail",
        "second@example.com",
      );
      const notThird = await TxAccount.findByUniqueConstraint(
        "uniqueEmail",
        "third@example.com",
      );
      expect(stillSecond.exists()).toBe(true);
      expect(notThird.exists()).toBe(false);
    });
  });

  test("beforeSave and beforeDelete hooks run during transaction preparation", async () => {
    await runWithBatchContext(async () => {
      const hookLog = [];
      TxDocument.registerPlugin({
        async beforeSave(data) {
          hookLog.push("doc:beforeSave");
          if (data.title) data.title = data.title.trim();
        },
      });
      TxPermission.registerPlugin({
        async beforeDelete(primaryId) {
          hookLog.push(`perm:beforeDelete:${primaryId}`);
        },
      });

      await TxPermission.create({
        docId: "d1",
        userId: "u1",
        role: "viewer",
      });

      const [createdDoc] = await transact([
        TxDocument.createOp({ title: "  Trimmed Title  " }),
        TxPermission.deleteOp({ docId: "d1", userId: "u1" }),
      ]);

      expect(createdDoc.title).toBe("Trimmed Title");
      expect(hookLog).toContain("doc:beforeSave");
      expect(hookLog).toContain(
        `perm:beforeDelete:${TxPermission._canonicalPrimaryId({ docId: "d1", userId: "u1" })}`,
      );
    });
  });

  test("refuses mixing tenants and keeps per-tenant transactions isolated", async () => {
    const otherTenant = ulid();
    const docA = await TenantContext.runWithTenant(testId, () =>
      runWithBatchContext(() =>
        TxDocument.create({ title: "Tenant A Doc", directShareCount: 0 }),
      ),
    );

    const opA = TenantContext.runWithTenant(testId, () =>
      TxDocument.updateOp(docA.docId, { directShareCount: "+1" }),
    );
    const opB = TenantContext.runWithTenant(otherTenant, () =>
      TxPermission.createOp({
        docId: docA.docId,
        userId: "u1",
        role: "viewer",
      }),
    );

    await expect(transact([opA, opB])).rejects.toThrow(ConfigurationError);
  });

  test("quiet updateOp + createOp commits atomically without changing modifiedAt/version or firing parent hooks", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Quiet Parent",
        directShareCount: 0,
      });
      const originalModifiedAt = doc.modifiedAt.getTime();
      const originalVersion = doc.version;

      // Ensure wall-clock advances so any modifiedAt stamp would be distinguishable
      await new Promise((r) => setTimeout(r, 25));

      const hookLog = [];
      TxDocument.registerPlugin({
        async beforeSave() {
          hookLog.push("doc:beforeSave");
        },
        async afterSave() {
          hookLog.push("doc:afterSave");
        },
      });
      TxPermission.registerPlugin({
        async beforeSave() {
          hookLog.push("perm:beforeSave");
        },
        async afterSave() {
          hookLog.push("perm:afterSave");
        },
      });

      // Prime loader cache to verify cache eviction still happens for quiet updateOp
      const cached = await TxDocument.find(doc.docId);
      expect(cached.directShareCount).toBe(0);

      await transact([
        TxDocument.updateOp(
          doc.docId,
          { directShareCount: "+1" },
          {
            condition: {
              $or: [
                { directShareCount: { $exists: false } },
                { directShareCount: { $lt: 2 } },
              ],
            },
            quiet: true,
          },
        ),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "user-1",
          role: "editor",
        }),
      ]);

      expect(hookLog).toEqual(["perm:beforeSave", "perm:afterSave"]);

      // Cached find() must see updated count (eviction worked) with unchanged modifiedAt & version
      const after = await TxDocument.find(doc.docId);
      expect(after.directShareCount).toBe(1);
      expect(after.modifiedAt.getTime()).toBe(originalModifiedAt);
      expect(after.version).toBe(originalVersion);

      const perm = await TxPermission.find(
        { docId: doc.docId, userId: "user-1" },
        { batchDelay: 0, bypassCache: true },
      );
      expect(perm.exists()).toBe(true);

      // Second share succeeds (count 1 -> 2), still quiet
      await transact([
        TxDocument.updateOp(
          doc.docId,
          { directShareCount: "+1" },
          {
            condition: {
              $or: [
                { directShareCount: { $exists: false } },
                { directShareCount: { $lt: 2 } },
              ],
            },
            quiet: true,
          },
        ),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "user-2",
          role: "viewer",
        }),
      ]);

      // Third share cancels at limit 2 with ConditionalCheckFailed (not itemNotFound)
      hookLog.length = 0;
      let limitErr;
      try {
        await transact([
          TxDocument.updateOp(
            doc.docId,
            { directShareCount: "+1" },
            {
              condition: {
                $or: [
                  { directShareCount: { $exists: false } },
                  { directShareCount: { $lt: 2 } },
                ],
              },
              quiet: true,
            },
          ),
          TxPermission.createOp({
            docId: doc.docId,
            userId: "user-3",
            role: "viewer",
          }),
        ]);
      } catch (e) {
        limitErr = e;
      }

      expect(limitErr).toBeInstanceOf(TransactionCanceledError);
      expect(limitErr.opIndex).toBe(0);
      expect(limitErr.code).toBe("ConditionalCheckFailed");
      expect(limitErr.failures[0].itemNotFound).toBe(false);
      expect(limitErr.item.directShareCount).toBe(2);
      expect(hookLog).toEqual(["perm:beforeSave"]); // no afterSave on cancel

      const blockedPerm = await TxPermission.find(
        { docId: doc.docId, userId: "user-3" },
        { batchDelay: 0, bypassCache: true },
      );
      expect(blockedPerm.exists()).toBe(false);

      // Missing parent cancels with itemNotFound: true
      let missingErr;
      try {
        await transact([
          TxDocument.updateOp(
            ulid(),
            { directShareCount: "+1" },
            {
              condition: {
                $or: [
                  { directShareCount: { $exists: false } },
                  { directShareCount: { $lt: 2 } },
                ],
              },
              quiet: true,
            },
          ),
          TxPermission.createOp({
            docId: "missing-doc",
            userId: "user-4",
            role: "viewer",
          }),
        ]);
      } catch (e) {
        missingErr = e;
      }

      expect(missingErr).toBeInstanceOf(TransactionCanceledError);
      expect(missingErr.opIndex).toBe(0);
      expect(missingErr.failures[0].itemNotFound).toBe(true);
    });
  });

  test("quiet +1 succeeds on a row where the counter attribute does not yet exist", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({ title: "Legacy Row" });
      // Remove directShareCount directly in DynamoDB to simulate a row created
      // before the counter field existed on the model.
      await TxDocument.documentClient.send(
        new UpdateCommand({
          TableName: TxDocument.table,
          Key: { _pk: doc._dyData._pk, _sk: doc._dyData._sk },
          UpdateExpression: "REMOVE directShareCount",
        }),
      );
      const originalModifiedAt = doc.modifiedAt.getTime();
      await new Promise((r) => setTimeout(r, 25));

      await transact([
        TxDocument.updateOp(
          doc.docId,
          { directShareCount: "+1" },
          {
            condition: {
              $or: [
                { directShareCount: { $exists: false } },
                { directShareCount: { $lt: 10 } },
              ],
            },
            quiet: true,
          },
        ),
        TxPermission.createOp({
          docId: doc.docId,
          userId: "user-legacy",
          role: "viewer",
        }),
      ]);

      const updated = await TxDocument.find(doc.docId, {
        batchDelay: 0,
        bypassCache: true,
      });
      expect(updated.directShareCount).toBe(1);
      expect(updated.modifiedAt.getTime()).toBe(originalModifiedAt);
    });
  });

  test("single-item Model.update(..., { quiet: true }) skips stamps/hooks and honours conditions & existence", async () => {
    await runWithBatchContext(async () => {
      const doc = await TxDocument.create({
        title: "Single Quiet",
        directShareCount: 0,
      });
      const originalModifiedAt = doc.modifiedAt.getTime();
      const originalVersion = doc.version;
      await new Promise((r) => setTimeout(r, 25));

      const hookLog = [];
      TxDocument.registerPlugin({
        async beforeSave() {
          hookLog.push("beforeSave");
        },
        async afterSave() {
          hookLog.push("afterSave");
        },
      });

      const updated = await TxDocument.update(
        doc.docId,
        { directShareCount: "+1" },
        {
          condition: {
            $or: [
              { directShareCount: { $exists: false } },
              { directShareCount: { $lt: 1 } },
            ],
          },
          quiet: true,
        },
      );

      expect(updated.directShareCount).toBe(1);
      expect(updated.modifiedAt.getTime()).toBe(originalModifiedAt);
      expect(updated.version).toBe(originalVersion);
      expect(hookLog).toEqual([]);

      // Subsequent cached find() reflects the updated value
      const cached = await TxDocument.find(doc.docId);
      expect(cached.directShareCount).toBe(1);

      // Condition fails at limit -> ConditionalError
      await expect(
        TxDocument.update(
          doc.docId,
          { directShareCount: "+1" },
          { condition: { directShareCount: { $lt: 1 } }, quiet: true },
        ),
      ).rejects.toThrow(ConditionalError);

      // Missing row -> ItemNotFoundError
      await expect(
        TxDocument.update(
          ulid(),
          { directShareCount: "+1" },
          {
            condition: {
              $or: [
                { directShareCount: { $exists: false } },
                { directShareCount: { $lt: 1 } },
              ],
            },
            quiet: true,
          },
        ),
      ).rejects.toThrow(ItemNotFoundError);
    });
  });
});
