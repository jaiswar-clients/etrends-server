// One-off data fix (Plan 1, item #6): stored file references that are absolute
// URLs ending in /v1/files/<key> (mostly http://10.0.77.201:3000/...) are
// reduced to the bare key so the API builds the right link.
//
// Take a mongodump of the database before running with APPLY=1.
//
// Dry run:  mongosh "$DATABASE_URL" --file docs/migrate-absolute-file-urls.mongosh.js
// Apply:    APPLY=1 mongosh "$DATABASE_URL" --file docs/migrate-absolute-file-urls.mongosh.js
//
// Dry run is the default and writes nothing. Both modes print one line per
// changed document (collection, _id, changed paths; first 300, then a count of
// the rest) followed by the counts report.
//
// Writes touch only the changed values: one updateOne per path, a per-path
// $set ("payments.3.invoice_document"), filtered on the old value so a
// concurrent edit of that field is never overwritten (that update then matches
// nothing and is counted as skipped; re-run to pick it up). Idempotent: a
// value that is already a bare key is not matched, so a second run changes
// nothing.
const APPLY = typeof process !== 'undefined' && process.env.APPLY === '1';
const MAX_LOG_LINES = 300;
const RE = /^https?:\/\/[^/]+\/v1\/files\//i;
const isAbsoluteFileUrl = (v) => typeof v === 'string' && RE.test(v);
const toKey = (v) => {
  if (!isAbsoluteFileUrl(v)) return v;
  const raw = v.replace(RE, '');
  try {
    return decodeURIComponent(raw);
  } catch (e) {
    return raw;
  }
};

// collection -> flat fields + array fields (array -> field(s) inside each item)
const SPEC = {
  orders: {
    flat: ['purchase_order_document'],
    arrays: {
      payment_terms: ['invoice_document'],
      agreements: ['document'],
      other_documents: ['url'],
    },
  },
  licenses: {
    flat: ['purchase_order_document', 'invoice_document'],
    arrays: { payment_terms: ['invoice_document'] },
  },
  customizations: {
    flat: ['purchase_order_document', 'invoice_document'],
    arrays: { payment_terms: ['invoice_document'] },
  },
  additionalservices: {
    flat: ['purchase_order_document', 'invoice_document', 'service_document'],
    arrays: { payment_terms: ['invoice_document'] },
  },
  amcs: {
    flat: [],
    arrays: { payments: ['invoice_document', 'purchase_order_document'] },
  },
};

const report = {};
const changedDocs = []; // one line per changed document
let applied = 0;
let skipped = 0;
const count = (key) => {
  report[key] = (report[key] || 0) + 1;
};
const idText = (id) =>
  id && typeof id.toHexString === 'function' ? id.toHexString() : String(id);

for (const [coll, spec] of Object.entries(SPEC)) {
  let docsChanged = 0;
  db[coll].find({}).forEach((doc) => {
    // { path, from, to } for every value that is an absolute file URL
    const changes = [];
    for (const f of spec.flat) {
      if (isAbsoluteFileUrl(doc[f])) {
        changes.push({ path: f, from: doc[f], to: toKey(doc[f]) });
        count(coll + '.' + f);
      }
    }
    for (const [arr, fields] of Object.entries(spec.arrays)) {
      if (!Array.isArray(doc[arr])) continue;
      doc[arr].forEach((item, i) => {
        if (!item) return;
        for (const f of fields) {
          if (isAbsoluteFileUrl(item[f])) {
            changes.push({
              path: arr + '.' + i + '.' + f,
              from: item[f],
              to: toKey(item[f]),
            });
            count(coll + '.' + arr + '.' + f);
          }
        }
      });
    }
    if (!changes.length) return;

    docsChanged++;
    changedDocs.push(
      coll +
        ' ' +
        idText(doc._id) +
        ' ' +
        changes.map((c) => c.path).join(', '),
    );
    if (APPLY) {
      for (const c of changes) {
        // Filter on the old value: a concurrent write to this path is never overwritten
        const res = db[coll].updateOne(
          { _id: doc._id, [c.path]: c.from },
          { $set: { [c.path]: c.to } },
        );
        if (res.modifiedCount === 1) applied++;
        else skipped++;
      }
    }
  });
  report[coll + ' (documents)'] = docsChanged;
}

changedDocs.slice(0, MAX_LOG_LINES).forEach((line) => print(line));
if (changedDocs.length > MAX_LOG_LINES)
  print('... ' + (changedDocs.length - MAX_LOG_LINES) + ' more');
if (APPLY) {
  report['updates applied'] = applied;
  report['updates skipped (value changed meanwhile, re-run)'] = skipped;
}
printjson(report);
print(APPLY ? 'Applied.' : 'Dry run only. Re-run with APPLY=1 to write.');
