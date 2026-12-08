// One-off repair (2026-12-08): orders edited without an AMC start date were saved
// with 1970-01-01 (new Date(null) in the order form), which shows the AMC tag on
// the Purchases list. Reset those placeholders to "not entered" (null).
// Only touches orders whose AMC has no payments yet.
//
// Dry run:  mongosh "$DATABASE_URL" --file docs/fix-epoch-amc-start-date.mongosh.js
// Apply:    APPLY=1 mongosh "$DATABASE_URL" --file docs/fix-epoch-amc-start-date.mongosh.js
const EPOCH_LIMIT = ISODate('1971-01-01');
const apply = typeof process !== 'undefined' && process.env.APPLY === '1';

const targets = db.orders
  .find({ amc_start_date: { $lt: EPOCH_LIMIT } }, { _id: 1, amc_id: 1, client_id: 1, amc_start_date: 1 })
  .toArray()
  .filter((o) => {
    const amc = o.amc_id ? db.amcs.findOne({ _id: o.amc_id }, { payments: 1 }) : null;
    return !amc || !(amc.payments || []).length;
  });

printjson(
  targets.map((o) => ({
    order: String(o._id),
    client: (db.clients.findOne({ _id: ObjectId(String(o.client_id)) }, { name: 1 }) || {}).name,
    amc_start_date: o.amc_start_date,
  })),
);

if (!apply) {
  print(`Dry run: ${targets.length} order(s) would be reset. Re-run with APPLY=1 to write.`);
} else {
  const orderIds = targets.map((o) => o._id);
  const amcIds = targets.map((o) => o.amc_id).filter(Boolean);
  const o = db.orders.updateMany({ _id: { $in: orderIds } }, { $set: { amc_start_date: null } });
  const a = db.amcs.updateMany(
    { _id: { $in: amcIds }, start_date: { $lt: EPOCH_LIMIT } },
    { $set: { start_date: null } },
  );
  print(`orders reset: ${o.modifiedCount}, amcs reset: ${a.modifiedCount}`);
}
