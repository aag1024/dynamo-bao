const dynamoBao = require("../src");
const { transact, TenantContext, runWithBatchContext } = dynamoBao;
const testConfig = require("./config");
const { BaoModel, PrimaryKeyConfig } = require("../src/model");
const {
  StringField,
  StringSetField,
  MapField,
  UlidField,
  CreateDateField,
  ModifiedDateField,
  VersionField,
} = require("../src/fields");
const { TransactionCanceledError } = require("../src/exceptions");
const { UpdateCommand } = require("../src/dynamodb-client");
const { pluginManager } = require("../src/plugin-manager");
const {
  cleanupTestDataByIteration,
  verifyCleanup,
  initTestModelsWithTenant,
} = require("./utils/test-utils");
const { ulid } = require("ulid");

class ColDocument extends BaoModel {
  static modelPrefix = "coldoc";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    docId: UlidField({ autoAssign: true }),
    title: StringField({ required: true }),
    collectionIds: StringSetField(),
    groupGrants: MapField(),
    version: VersionField(),
    createdAt: CreateDateField(),
    modifiedAt: ModifiedDateField(),
  };

  static primaryKey = PrimaryKeyConfig("docId");
}

class ColMembership extends BaoModel {
  static modelPrefix = "colmem";
  static iterable = true;
  static iterationBuckets = 1;

  static fields = {
    collectionId: StringField({ required: true }),
    documentId: StringField({ required: true }),
  };

  static primaryKey = PrimaryKeyConfig("collectionId", "documentId");
}

const MODELS = [ColDocument, ColMembership];

describe("Server-side set and map update operators (integration)", () => {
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

  test("two concurrent $adds of different elements to an absent set both land", async () => {
    const doc = await runWithBatchContext(() =>
      ColDocument.create({ title: "Concurrent Set Doc" }),
    );
    // Confirm collectionIds starts absent in DynamoDB
    expect(doc._dyData.collectionIds).toBeUndefined();

    await Promise.all([
      runWithBatchContext(() =>
        transact([
          ColMembership.createOp({
            collectionId: "col-A",
            documentId: doc.docId,
          }),
          ColDocument.updateOp(
            doc.docId,
            { collectionIds: { $add: ["col-A"] } },
            { quiet: true },
          ),
        ]),
      ),
      runWithBatchContext(() =>
        transact([
          ColMembership.createOp({
            collectionId: "col-B",
            documentId: doc.docId,
          }),
          ColDocument.updateOp(
            doc.docId,
            { collectionIds: { $add: ["col-B"] } },
            { quiet: true },
          ),
        ]),
      ),
    ]);

    const reloaded = await runWithBatchContext(() =>
      ColDocument.find(doc.docId, { batchDelay: 0, bypassCache: true }),
    );
    expect([...reloaded.collectionIds].sort()).toEqual(["col-A", "col-B"]);
  });

  test("two concurrent $sets of different keys on an absent map both land", async () => {
    const doc = await runWithBatchContext(() =>
      ColDocument.create({ title: "Concurrent Map Doc" }),
    );
    // Explicitly remove groupGrants so the parent map attribute starts absent
    await ColDocument.documentClient.send(
      new UpdateCommand({
        TableName: ColDocument.table,
        Key: { _pk: doc._dyData._pk, _sk: doc._dyData._sk },
        UpdateExpression: "REMOVE groupGrants",
      }),
    );

    await Promise.all([
      runWithBatchContext(() =>
        transact([
          ColMembership.createOp({
            collectionId: "grant-G",
            documentId: doc.docId,
          }),
          ColDocument.updateOp(
            doc.docId,
            { groupGrants: { $set: { "org:group-G": "read" } } },
            { quiet: true },
          ),
        ]),
      ),
      runWithBatchContext(() =>
        transact([
          ColMembership.createOp({
            collectionId: "grant-H",
            documentId: doc.docId,
          }),
          ColDocument.updateOp(
            doc.docId,
            { groupGrants: { $set: { "org:group-H": "write" } } },
            { quiet: true },
          ),
        ]),
      ),
    ]);

    const reloaded = await runWithBatchContext(() =>
      ColDocument.find(doc.docId, { batchDelay: 0, bypassCache: true }),
    );
    expect(reloaded.groupGrants).toEqual({
      "org:group-G": "read",
      "org:group-H": "write",
    });
  });

  test("$add of existing and $remove of missing are no-ops; $remove of last element removes attribute", async () => {
    await runWithBatchContext(async () => {
      const doc = await ColDocument.create({
        title: "Idempotent Set",
        collectionIds: new Set(["col-1"]),
      });

      // $add existing -> still { "col-1" }
      const afterAdd = await ColDocument.update(
        doc.docId,
        { collectionIds: { $add: ["col-1"] } },
        { quiet: true },
      );
      expect([...afterAdd.collectionIds]).toEqual(["col-1"]);

      // $remove missing -> still { "col-1" }
      const afterMissingRemove = await ColDocument.update(
        doc.docId,
        { collectionIds: { $remove: ["col-missing"] } },
        { quiet: true },
      );
      expect([...afterMissingRemove.collectionIds]).toEqual(["col-1"]);

      // $remove last element -> attribute removed from DynamoDB item
      const afterLastRemove = await ColDocument.update(
        doc.docId,
        { collectionIds: { $remove: ["col-1"] } },
        { quiet: true },
      );
      expect([...afterLastRemove.collectionIds]).toEqual([]);
      expect(afterLastRemove._dyData.collectionIds).toBeUndefined();
    });
  });

  test("$unset of last key leaves an empty map and $unset on missing key or absent map is a no-op", async () => {
    await runWithBatchContext(async () => {
      const doc = await ColDocument.create({
        title: "Map Unset",
        groupGrants: { "g:1": "read" },
      });

      // Unset missing key -> no-op
      const afterMissing = await ColDocument.update(
        doc.docId,
        { groupGrants: { $unset: ["g:missing"] } },
        { quiet: true },
      );
      expect(afterMissing.groupGrants).toEqual({ "g:1": "read" });

      // Unset last key -> empty map {} remains stored
      const afterLast = await ColDocument.update(
        doc.docId,
        { groupGrants: { $unset: ["g:1"] } },
        { quiet: true },
      );
      expect(afterLast.groupGrants).toEqual({});
      expect(afterLast._dyData.groupGrants).toEqual({});

      // Unset on completely absent map attribute -> safe no-op
      await ColDocument.documentClient.send(
        new UpdateCommand({
          TableName: ColDocument.table,
          Key: { _pk: doc._dyData._pk, _sk: doc._dyData._sk },
          UpdateExpression: "REMOVE groupGrants",
        }),
      );
      const afterAbsent = await ColDocument.update(
        doc.docId,
        { groupGrants: { $unset: ["g:1"] } },
        { quiet: true },
      );
      expect(afterAbsent.groupGrants).toEqual({});
      expect(afterAbsent._dyData.groupGrants).toEqual({});
    });
  });

  test("$add under $size < N condition succeeds below N and cancels at N naming the op", async () => {
    await runWithBatchContext(async () => {
      const doc = await ColDocument.create({ title: "Bounded Set" });
      const sizeCondition = {
        $or: [
          { collectionIds: { $exists: false } },
          { collectionIds: { $size: { $lt: 2 } } },
        ],
      };

      // 0 -> 1 succeeds
      await transact([
        ColMembership.createOp({ collectionId: "c1", documentId: doc.docId }),
        ColDocument.updateOp(
          doc.docId,
          { collectionIds: { $add: ["c1"] } },
          { quiet: true, condition: sizeCondition },
        ),
      ]);

      // 1 -> 2 succeeds
      await transact([
        ColMembership.createOp({ collectionId: "c2", documentId: doc.docId }),
        ColDocument.updateOp(
          doc.docId,
          { collectionIds: { $add: ["c2"] } },
          { quiet: true, condition: sizeCondition },
        ),
      ]);

      // 2 -> 3 cancels on op 1
      let caught;
      try {
        await transact([
          ColMembership.createOp({ collectionId: "c3", documentId: doc.docId }),
          ColDocument.updateOp(
            doc.docId,
            { collectionIds: { $add: ["c3"] } },
            { quiet: true, condition: sizeCondition },
          ),
        ]);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(TransactionCanceledError);
      expect(caught.opIndex).toBe(1);
      expect(caught.code).toBe("ConditionalCheckFailed");
      expect(caught.item.collectionIds).toEqual(
        expect.arrayContaining(["c1", "c2"]),
      );

      // c3 membership was rolled back
      const m3 = await ColMembership.find(
        { collectionId: "c3", documentId: doc.docId },
        { batchDelay: 0, bypassCache: true },
      );
      expect(m3.exists()).toBe(false);
    });
  });

  test("quiet: true skips modifiedAt/version/hooks while non-quiet updates them as normal, and both invalidate cache", async () => {
    await runWithBatchContext(async () => {
      const doc = await ColDocument.create({ title: "Hook & Stamp Check" });
      const origMod = doc.modifiedAt.getTime();
      const origVer = doc.version;
      await new Promise((r) => setTimeout(r, 25));

      const hooks = [];
      ColDocument.registerPlugin({
        async beforeSave() {
          hooks.push("beforeSave");
        },
        async afterSave() {
          hooks.push("afterSave");
        },
      });

      // Prime cache
      await ColDocument.find(doc.docId);

      // Quiet $set: no hooks, no modifiedAt/version change, cache evicted
      await transact([
        ColDocument.updateOp(
          doc.docId,
          { groupGrants: { $set: { "g:quiet": "read" } } },
          { quiet: true },
        ),
      ]);
      expect(hooks).toEqual([]);
      const afterQuiet = await ColDocument.find(doc.docId);
      expect(afterQuiet.groupGrants).toEqual({ "g:quiet": "read" });
      expect(afterQuiet.modifiedAt.getTime()).toBe(origMod);
      expect(afterQuiet.version).toBe(origVer);

      await new Promise((r) => setTimeout(r, 25));

      // Non-quiet $set: hooks fire, modifiedAt & version advance
      await transact([
        ColDocument.updateOp(doc.docId, {
          groupGrants: { $set: { "g:loud": "write" } },
        }),
      ]);
      expect(hooks).toEqual(["beforeSave", "afterSave"]);
      const afterLoud = await ColDocument.find(doc.docId);
      expect(afterLoud.groupGrants).toEqual({
        "g:quiet": "read",
        "g:loud": "write",
      });
      expect(afterLoud.modifiedAt.getTime()).toBeGreaterThan(origMod);
      expect(afterLoud.version).not.toBe(origVer);
    });
  });
});
