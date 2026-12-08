// One-off data fix (Plan 1, item #6): stored file references that are absolute
// URLs ending in /v1/files/<key> (mostly http://10.0.77.201:3000/...) are
// reduced to the bare key so the API builds the right link.
//
// Dry run:  mongosh "$DATABASE_URL" --file docs/migrate-absolute-file-urls.mongosh.js
// Apply:    APPLY=1 mongosh "$DATABASE_URL" --file docs/migrate-absolute-file-urls.mongosh.js
const APPLY = typeof process !== 'undefined' && process.env.APPLY === '1';
const RE = /^https?:\/\/[^/]+\/v1\/files\//i;
const toKey = (v) => {
  if (typeof v !== 'string' || !RE.test(v)) return v;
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
    arrays: { payment_terms: ['invoice_document'], agreements: ['document'], other_documents: ['url'] },
  },
  licenses: { flat: ['purchase_order_document', 'invoice_document'], arrays: { payment_terms: ['invoice_document'] } },
  customizations: { flat: ['purchase_order_document', 'invoice_document'], arrays: { payment_terms: ['invoice_document'] } },
  additionalservices: {
    flat: ['purchase_order_document', 'invoice_document', 'service_document'],
    arrays: { payment_terms: ['invoice_document'] },
  },
  amcs: { flat: [], arrays: { payments: ['invoice_document', 'purchase_order_document'] } },
};

const report = {};
for (const [coll, spec] of Object.entries(SPEC)) {
  let docsChanged = 0;
  db[coll].find({}).forEach((doc) => {
    const set = {};
    for (const f of spec.flat) {
      if (RE.test(doc[f] || '')) {
        set[f] = toKey(doc[f]);
        report[coll + '.' + f] = (report[coll + '.' + f] || 0) + 1;
      }
    }
    for (const [arr, fields] of Object.entries(spec.arrays)) {
      if (!Array.isArray(doc[arr])) continue;
      let touched = false;
      const next = doc[arr].map((item) => {
        if (!item) return item;
        const copy = Object.assign({}, item);
        for (const f of fields) {
          if (RE.test(copy[f] || '')) {
            copy[f] = toKey(copy[f]);
            touched = true;
            report[coll + '.' + arr + '.' + f] = (report[coll + '.' + arr + '.' + f] || 0) + 1;
          }
        }
        return copy;
      });
      if (touched) set[arr] = next;
    }
    if (Object.keys(set).length) {
      docsChanged++;
      if (APPLY) db[coll].updateOne({ _id: doc._id }, { $set: set });
    }
  });
  report[coll + ' (documents)'] = docsChanged;
}
printjson(report);
print(APPLY ? 'Applied.' : 'Dry run only. Re-run with APPLY=1 to write.');
