import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { database, setup } from "../../../tests/helpers.js";
import { billing } from "../src/index.js";

test("the 0.4.0 migration preserves receipts, allows shared periods and rejects duplicate references", async () => {
  const db = await database();
  const previous = billing({ credits: {} });
  const model = "billingCreditPayments";
  const table = previous.schema[model];
  const periodId = { ...table.fields.periodId, unique: true };
  previous.schema[model] = {
    fields: { ...table.fields, periodId },
    indexes: table.indexes.filter((index) => !index.fields.includes("periodId")),
  };
  const old = await setup([previous], db);
  const { id } = await old.user();
  const receipt = {
    userId: id,
    reference: "base",
    periodId: "jan",
    amount: 100,
    pending: false,
    refundAmount: 5,
    paymentAmount: 20,
    adjustedAt: 123,
  };
  await old.adapter.create({ model, data: receipt });
  const upgrade = { ...receipt, reference: "upgrade", amount: 200, refundAmount: 0 };
  await expect(old.adapter.create({ model, data: upgrade })).rejects.toThrow();

  const dialect = db instanceof Database ? "sqlite" : "postgres";
  const sql = await Bun.file(import.meta.dir + "/../examples/share-period-" + dialect + ".sql").text();
  if (db instanceof Database) db.exec(sql);
  else await db.query(sql);
  const { adapter } = await setup([billing({ credits: {} })], db);
  expect(await adapter.findOne({ model, where: [{ field: "reference", value: "base" }] })).toMatchObject(
    receipt,
  );
  await adapter.create({ model, data: upgrade });
  await expect(adapter.create({ model, data: { ...upgrade, periodId: "feb" } })).rejects.toThrow();
  expect(await adapter.count({ model })).toBe(2);
});
