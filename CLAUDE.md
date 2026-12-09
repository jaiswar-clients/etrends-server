# Project Context for Claude

## Revenue Calculation Rules

### New Sales Revenue

New sales revenue includes FOUR sources. All must be summed:

1. **Orders** (`productorders` collection): Query by `'payment_terms.invoice_date'` in range. Inside loop, check `termInvoiceDate` is within range. Iterate `payment_terms` where `status` is `paid` or `invoice`. Revenue = `term.calculated_amount`.
2. **Standalone Customizations** (`customizations` collection): Query by `invoice_date` in range, `payment_status` in (`paid`, `invoice`), `deleted != true`. Revenue = `cost`. Group by `invoice_date`.
3. **Standalone Licenses** (`licenses` collection): Query by `invoice_date` in range, `payment_status` in (`paid`, `invoice`), `deleted != true`. Revenue = `license.rate.amount * total_license`. Group by `invoice_date`.
4. **Additional Services** (`additionalservices` collection): Query by `invoice_date` in range, `payment_status` in (`paid`, `invoice`), `deleted != true`. Revenue = `cost`. Group by `invoice_date`. Client resolved via `order_id` (no `client_id` on document).

**Strict rule**: Use `invoice_date` ONLY for all new sales queries. Do NOT use `purchased_date`, `purchase_date`, or `purchased_date` anywhere for revenue date filtering or grouping.

**Important**: Customizations and licenses are stored in separate collections. The `order.customizations` and `order.licenses` arrays in the Order schema are rarely populated in practice. Always query the standalone collections.

**License order_id**: `license.order_id` is stored as a STRING in MongoDB, not ObjectId. Mongoose `findById()` casts it automatically.

**CRITICAL: `payment_terms.invoice_date` is stored as BSON string, not Date**. MongoDB cannot compare strings with Date objects using `$gte`/`$lte`. For order queries, use ISO string bounds:
```typescript
'payment_terms.invoice_date': { $gte: start.toISOString(), $lte: end.toISOString() }
```
Inside loops, parse with `new Date(term.invoice_date)` before comparing.

`customizations.invoice_date` and `licenses.invoice_date` ARE proper BSON dates — Date-object queries work for them.

### AMC Revenue

**Period placement** — always via `RevenueCalculatorService.amcRowDate(payment)`, never `payment.from_date` directly: an AMC payment is placed by its period start (`from_date`), EXCEPT an `invoice` / `paid` payment whose `invoice_date` falls in a LATER FY than `from_date` — that is revenue of the invoice FY, placed by `invoice_date` (client rule 2026-12-08: AMC Mar 2026 = FY25-26, invoiced Apr 2026 → FY26-27 revenue). Same-FY late invoicing, advance invoicing and proforma / to_be_created payments keep `from_date`. Used by every Revenue Dashboard AMC site + drill-down (basis label "Invoice date (AMC invoiced in a later FY)"). Legacy `report.service.ts` endpoints (old Reports page, not mounted in the UI) still group by `order.amc_start_date` and were not changed.

### Inactive date rule (client rule 2026-12-08)

Data dated BEFORE an inactive date stays visible and counted everywhere (lists, exports, outstanding payments, dashboard); data dated on or after it is excluded. Never drop a whole order, AMC or client with `status === 'inactive'`. The rule lives in `src/modules/order/utils/inactive-rule.ts`. These are client decisions of 2026-12-08, each implemented as stated and still pending client confirmation (changing one later is a small edit in the function named):

- **Inactive date.** Two things set one: the order (the later of its latest `status_logs` entry with `to: 'inactive'` and `cancelled_at`) and the client (`Client.inactive_date`, set on the Client page, covers all its orders). The earlier of the two applies. A legacy order that is `inactive` with no date on record is inactive from the beginning (`INACTIVE_FROM_ALWAYS`), exactly as before: it stays hidden from dated views until a date is entered.
- **Inactive client.** `ClientService.getInactiveClientIds`: its `inactive_date` is today or earlier, or it has orders and every one is inactive today. A client without orders, with a status-less order, or whose orders go inactive only from a future date is active. The Clients list filter and the Active / Inactive chips (`getClientStats`) both use it.
- **Purchases.** A financial year matches an order purchased in it, a sub-item or payment term invoiced in it, or an AMC with a payment period overlapping it. An order that went inactive before the FY starts is hidden for that FY (`orderActiveBeforeFilter` in `buildOrderFilterQuery`) and shown for earlier FYs and All Years; `include_cancelled=true` shows everything. The Purchases export uses the same filter.
- **Clients page.** The FY filter runs inside the query (`ClientService.getClientIdsInFY`), so paging, totals, the export and the stats agree. It counts a client when it was created in the FY (a new client without orders is Active by rule and must show), an order was purchased in it, a payment term was invoiced in it (orders and standalone items), a standalone licence / customization / additional service is dated in it (its invoice date or purchase date; the client is resolved through `order_id` -> `order.client_id`), or an AMC payment period overlaps it. The inactive rule applies per row: a row dated on or after the order's or client's inactive date does not count. This is not the Purchases FY filter, which works per order (purchase date, sub-items, payment terms, AMC periods or AMC start date) and hides orders that went inactive before the FY start.
- **Client Health.** `RevenueCalculatorService.getClientActivity` is the single definition behind the card and its drill-down: non-deleted, non-parent clients; active = an order payment term invoiced in the FY or a non-proforma AMC payment placed in the FY, before any inactive date.
- **Delete Client.** Refused with a 400 while the client still has orders (it used to hard-delete the orders, invoices and AMCs). Delete those orders first, or set `Client.inactive_date` / mark the orders inactive to keep their history.

Usage (compute `since` once per order / AMC, then test each row by the date it is placed by):

```typescript
const since = inactiveSince(order, clientInactiveDates.get(refKey(amc.client_id))); // Date | null
...
if (isInactiveOn(since, placed.date)) continue;
```

Sites that use it: `RevenueCalculatorService` (`calculateAMCRevenue`, `getExpectedVsCollected`, `getMonthlyBreakdown`, `getTopPerformers`, `getClientConcentrationRisk`, `getClientWiseRevenueBreakdown`, and `getClientHealthMetrics` through `getClientActivity`), the AMC rows of `DashboardDrilldownService`, `OrderService` (AMC list and `exportAmcToExcel` via `amcPaymentsBeforeInactive`, Outstanding Payments `getPendingPayments` and its export, Purchases `buildOrderFilterQuery`), `ClientService` (`getInactiveClientIds`, `getClientIdsInFY`) and `ReminderService` (`checkAgreementExpiryAndSendReminder`, plus the AMC crons `checkAMCPendingPaymentsAndSendReminder` / `checkAMCUpcomingPaymentsAndSendReminder`, which skip a payment dated by its `from_date` on or after the inactive date). Not covered on purpose: new-sales revenue (an invoice already raised on an inactive order still counts), `ClientService.getAuditorCounts` (a snapshot of seats today) and the legacy `report.service.ts` (not mounted in the UI).

**`Order.client_id` is a Mongoose `Mixed` path**: prod stores it as a STRING for every order (AMCs store ObjectIds), and Mongoose does not cast it. Wherever you filter orders by client, query both forms (`{ $in: [str, new Types.ObjectId(str)] }`) and key maps with `refKey()`; never assume an ObjectId.

### Data Model Notes

- **Order statuses**: `active`, `inactive`. 19 inactive orders exist as of 2026-05-15.
- **Client deleted**: Only 1 soft-deleted client (`"Etrends Test"`). A client that still has orders cannot be deleted (400); delete those orders first, or set `Client.inactive_date` / mark the orders inactive to keep their history.
- **Inactive client**: `ClientService.getInactiveClientIds` — its `inactive_date` is today or earlier, or it has orders and all are inactive today. A client without orders, or with a status-less order, is active.
- **Financial-year clients**: `ClientService.getClientIdsInFY` — counts clients created in the FY, orders purchased, payment terms invoiced (orders and standalone items), standalone items dated in the FY, and AMC payment periods overlapping the FY, applying the inactive rule per row. Not the Purchases FY filter, which works per order (purchase date, sub-items, terms, AMC periods or AMC start date) and hides orders inactive before the FY start.
- **Collections**: `orders` (not `productorders` — Mongoose pluralizes to `orders`).
- **Add-on AMC rate** (client rule 2026-12-09): a licence, customization or additional service whose `amc_percentage` is missing, null, 0 or not a positive number uses the ORDER's AMC rate (`order.amc_rate.percentage`); a positive one is used as given. `amc_rate.amount = cost × percentage / 100`, not rounded. One helper decides it: `resolveAddonAmcRate` (`src/modules/order/utils/addon-amc-rate.ts`), used by the three `add*` methods and, when the cost or the percentage changes, by the three `update*ById` (they move the parent AMC `total_cost` / `amount` by the difference). The client never sent `amc_percentage`, so older add-ons have 0%: `npm run migrate:addon-amc-rate` (dry run; `-- --apply` writes; take a `mongodump` first) gives them the order rate and adds the difference to the order's AMC `amount` and to its unbilled payments (`to_be_created`, `proforma`, legacy `pending`) dated on or after the add-on's start date. Invoice and paid payments are never touched; a second run changes nothing. A payment that already carries a licence / customization at the order rate (made by `createAmcPaymentsTillYear`: `amc_rate_amount` within 1 rupee of `total_cost × amc_rate_applied / 100` and `total_cost` holding the add-on's cost) is left alone for that add-on, so it is not counted twice; additional services are always added, and the same check on the AMC document (`amc.total_cost`, `amc.amount`, `amc.amc_percentage`, else the order's rate) leaves `amc.amount` as it is for a licence / customization it already holds. The summary prints how many payments and AMC amounts were skipped, per order and in total. Dates are compared by LOCAL day (as `getAmcReviewByOrderId` does), so run it with the same time zone as the API server (e.g. `TZ=Asia/Kolkata npm run migrate:addon-amc-rate`; the summary prints the zone it used) and run it right after the deploy, before users edit add-ons. An edit form re-saves `amc_percentage`: a legacy 0% add-on saved with an unchanged cost and 0 stays at 0% (`planAddonAmcUpdate` returns null), so it is still picked up by the script.
- **FY**: April 1 to March 31.

## Gotchas

- **AMC start date placeholder**: `amc_start_date` / `amc.start_date` of 1970-01-01 means "not entered" (old order-form bug, `new Date(null)`). Read/write through `toAmcStartDate()` (`src/modules/order/utils/amc-start-date.ts`), which maps missing / invalid / epoch to null. Repair script: `docs/fix-epoch-amc-start-date.mongosh.js`.
- **First AMC payment**: created by "Review and Add Payments" (`getAmcReviewByOrderId` → `addPaymentsIntoAmc`) or single-AMC "Create Payments" (`createAmcPaymentsTillYear(..., { createOpening: true })`). The bulk run (`createAmcPaymentsTillYearForAllAmcs`) deliberately skips AMCs without payments.
- `customizationModel` does NOT have a `client_id` field. Client must be resolved via `customization.order_id -> order.client_id`.
- `licenseModel` also lacks `client_id`. Same resolution path.
- `additionalServiceModel` also lacks `client_id`. Same resolution path.
- `getClientHealthMetrics` previously did NOT populate `order_id` on AMCs. Must add `.populate({ path: 'order_id', model: 'Order' })` to check order status.

## Schema Pitfalls

### Array-of-ObjectId refs: use `MongooseSchema.Types.ObjectId`, NOT `Types.ObjectId`

NestJS `@Prop` for array-of-ref fields MUST use `mongoose.Schema.Types.ObjectId` (the SchemaType), NOT `mongoose.Types.ObjectId` (the BSON type). `@nestjs/mongoose`'s `DefinitionsFactory.inspectTypeDefinition` only recognizes types whose prototype extends `mongoose.SchemaType` (via `isMongooseSchemaType()`). `Types.ObjectId` (BSON) does NOT — it compiles to a `Mixed` caster with no `ref`, so `.populate()` silently no-ops and returns raw string ids. `MongooseSchema.Types.ObjectId` (SchemaType) compiles correctly to an `ObjectId` caster with `ref` preserved.

```typescript
// WRONG — caster.instance = Mixed, ref = undefined, populate no-ops
@Prop({ type: [{ type: Types.ObjectId, ref: 'Product' }] })
products: Types.ObjectId[];

// CORRECT — caster.instance = ObjectId, ref = 'Product', populate works
@Prop({ type: [{ type: MongooseSchema.Types.ObjectId, ref: 'Product' }] })
products: Types.ObjectId[];
```

This was the root cause of `product_names: [null]` in pending-payments: `.populate('products')` returned raw string ids, then `p.short_name` on a string returned `undefined`, serializing to `[null]`.

Affected props in `product-order.schema.ts` (all fixed 2026-07-08): `products`, `licenses`, `customizations`, `additional_services`. Single-ref props (`client_id`, `amc_id`) are declared with `Types.ObjectId` too: `.populate()` on them works when the model is given explicitly (`populate({ path, model })`), but `Order.client_id` is a `Mixed` path that Mongoose does not cast, so a filter on it must match both the string and the ObjectId form (see the `Order.client_id` note under the inactive date rule).

Note: DB stores these refs as STRINGS, not ObjectIds (all 157 product refs are strings). Mongoose casts strings to ObjectId for populate automatically once the caster is correct — no data migration needed.

## Pending Payments

### Calculation source

Pending payments for new orders come SOLELY from `order.payment_terms` entries (one row per term, `amount = pt.calculated_amount`). This is the only correct source.

UI name is **Outstanding Payments** (route `/outstanding-payments`; `/pending-payments` redirects). The API (`GET /orders/pending-payments`, `/orders/export-pending-payments`) takes `status` (comma-separated); default = outstanding = `invoice` only (client requirement 2026-11-22). Other statuses can be requested explicitly. Rows dated on or after the order's / client's inactive date are dropped, earlier ones stay outstanding (see the inactive date rule above). Row `invoice_date` is the real invoice date (null when not invoiced); `row_date` only decides which date range a row falls in, and is the sort key when `invoice_date` is empty. For order and standalone-item terms it is the invoice date, else the PO date; for AMC rows it is always the payment's `from_date` (the period start), never its `invoice_date`, even when the payment is invoiced (this differs from the Revenue Dashboard, which places an AMC payment by `amcRowDate`).

### `pending_balance` / `total_paid` are STALE — do not trust

`order.pending_balance` and `order.total_paid` are set ONLY at order creation (`order.service.ts:402-403`) and NEVER updated afterwards, despite the schema comment claiming "Updated on payment_term status changes and on AMC assignment." The update code does not exist anywhere in `src/` — only the `backfill-pending-balance.ts` script computes them, and it was never run for most orders.

Example (Suzlon order `6a4778dc00ebc8a39bcb5556`): `total_paid=0`, `pending_balance=650000` while `payment_terms[0]` (375000) is `status: 'paid'`. Real values should be `total_paid=375000`, `pending_balance=275000`.

Do NOT use `pending_balance` for any pending calculation. Derive from `payment_terms` directly:
```typescript
const paid    = payment_terms.filter(t => t.status === 'paid').reduce((s,t) => s + t.calculated_amount, 0);
const pending = payment_terms.filter(t => ['to_be_created','invoice'].includes(t.status)).reduce((s,t) => s + t.calculated_amount, 0);
const remaining = base_cost - paid; // = pending + any unscheduled gap
```

### Removed: "PO balance gap" row (Scenario 3)

Previously `getPendingPayments` (order.service.ts) synthesized an extra `_gap` row when `pending_balance > pendingInvoiceSum`. This was removed 2026-07-08 because: (a) it depended on the stale `pending_balance` field, producing phantom rows (275000 ghost row for Suzlon); (b) 0/128 active orders legitimately triggered it; (c) `payment_terms` already represents all scheduled payments — anything outside a term is unscheduled, not "pending payment."

## Dashboard drill-downs

Every Revenue Dashboard card opens a table from `GET /reports/drilldown?card=...` (`DashboardDrilldownService`); `GET /reports/drilldown/export` streams the same table as xlsx (honours `filterValues` / `search`). Revenue cards reuse `RevenueCalculatorService` eligibility (invoice + paid; AMC also needs `order.amc_start_date`) so table totals equal the card values. Status Date = received date (paid) / invoice date (invoice) / proforma date (proforma, AMC only) / empty (to_be_created).

## Payment terms on licenses / customizations

Licenses and customizations have `payment_terms` (same shape as `orders.payment_terms`; base = `rate.amount × total_license` / `cost`). Item-level `payment_status`, `invoice_*`, `payment_receive_date` are a summary written on save (`summarizePaymentTerms`). Reports must iterate terms via `effectivePaymentTerms()` / `RevenueCalculatorService.standaloneTermRows()` (`src/modules/order/utils/standalone-payment-terms.ts`); items without terms (pre-migration) are treated as one 100% term. Migration: `npm run migrate:standalone-terms` (idempotent).

## Payment status lifecycle

`PAYMENT_STATUS_ENUM`: `to_be_created` -> `proforma` -> `invoice` -> `paid`. Shared by `orders.payment_terms[].status`, `amcs.payments[].status`, and `payment_status` on licenses / customizations / additional services. Default for new rows is `to_be_created` (UI label "To be Created", see `PAYMENT_STATUS_LABELS`).

`to_be_created` replaced the legacy `pending` value on 2026-11-21. Existing data is converted by `npm run migrate:payment-status` (see `MIGRATIONS.md`). Controllers still map a legacy `pending` in the `filter` / `payment_status` query params to `to_be_created` via `normalizePaymentStatus`. "Pending Payments" (the page/endpoint) is unchanged as a concept: it lists `to_be_created` + `invoice` rows.

## Testing

- `npm test` runs everything (`jest --maxWorkers=2`); `npm run test:unit` skips the integration specs (`--maxWorkers=4`); `npm run test:int` runs only `*.int.spec.ts` (`--maxWorkers=2`). Never run bare `jest` (22 CPUs / 14 GB RAM: the default 21 workers get the terminal killed). To run one spec pass its **file path** (`npx jest --maxWorkers=2 src/modules/order/services/amc-cron.int.spec.ts`), never a directory (a directory also starts a MongoDB per integration spec). `npm run test:unit -- <path>` and `npm run test:int -- <path>` pass **paths only**: both scripts already end in `--`, so anything after it is read as a test path pattern, not as a flag. For any other flag (`-t`, `--coverage`, `--runInBand`, `--detectOpenHandles`) call Jest directly: `npx jest --maxWorkers=2 <flags> <path>`.
- Measured 9 Dec 2026 on this machine (22 CPUs, warm `mongod` cache; Jest's own time, add 2-4 s for npm start-up): `npm test` 34 suites / 404 tests in about 20-40 s; `npm run test:unit` 22 suites / 234 tests; `npm run test:int` 12 suites / 170 tests (each integration spec starts its own `mongod`). A first run on a machine without the cached `mongod` binary also downloads it (see below).
- Integration specs (`*.int.spec.ts`) call `useHarness()` (`test/support/harness.ts`): an in-memory MongoDB (mongodb-memory-server, one `mongod` per spec file, its own database, dropped at the end), the REAL schemas of `src/db/schema` and the real `OrderService`, `RevenueCalculatorService`, `DashboardDrilldownService`, `ClientService`, `ReminderService` and `StorageService` (on a temp folder); only the logger, the mail service, the config and the cache are stubs. No `--runInBand` needed. The pure-logic specs (`*.spec.ts`) stay fast and need no database.
- The `mongod` version is pinned in `package.json` (`config.mongodbMemoryServer.version`, 8.0.34; the library default would be 8.2.6). `npm install` of the dev dependency downloads that binary once into `~/.cache/mongodb-binaries`. Production installs do not need it: `npm ci --omit=dev` skips dev dependencies, and `MONGOMS_DISABLE_POSTINSTALL=1 npm ci` skips the download when the dev dependencies are installed anyway.
- Fallbacks if `mongod` cannot start: `MONGOMS_DISTRO=<distro>` (e.g. an older Ubuntu build), `MONGOMS_SYSTEM_BINARY=/path/to/mongod`, or `TEST_MONGO_URI=mongodb://127.0.0.1:27018` against `docker run --rm -d -p 27018:27017 mongo:8.0` (each spec file still gets its own database).
- Node versions: the server tests need **Node >= 20.19** (`mongodb-memory-server` 11 declares `engines.node >= 20.19.0`; on older Node it warns at install and can fail to start). The client tests (`cd client && npm test`) import `.ts` files straight from `node --test`, which needs **Node >= 22.18** (type stripping on by default).
- An aborted run (Ctrl-C, killed terminal, OOM kill) can leave `/tmp/mongo-mem-*` data folders and, rarely, a `mongod` process behind. Check with `pgrep -fa mongod`; kill only a `mongod` whose command line contains `mongodb-memory-server` or `mongodb-binaries`. The folders are safe to delete (`rm -rf /tmp/mongo-mem-*`) once no test is running.
- Tests never reach a real database. `test/jest.setup-env.ts` points `DATABASE_URL` and `TARGET_DATABASE_URL` at a closed port, and the harness refuses any `TEST_MONGO_URI` or MongoDB address that is not on this machine (`127.0.0.1`, `localhost`, `[::1]`). `test/jest.global-setup.ts` / `jest.setup-env.ts` pin the time zone to Asia/Kolkata.
- Fixtures (`test/support/fixtures.ts`, reached as `h.fx`) build production-shaped data: `Order.client_id` a string, `payment_terms.invoice_date` an ISO string, licence / customization / service `order_id` a string, AMC ids ObjectIds, legacy statuses, soft-deleted rows. Dates: `ist('2026-05-14')` (India midnight), `istIso(...)`, `freezeToday('2026-12-09')` (fakes only `Date`, undone after each test), `eventually(...)`.
- All Revenue Dashboard expectations come from the table at the top of `test/support/revenue-world.ts` (one seeded company, financial year 2026-27); change the table and the seed together.
- A test fails when a service logged an error and the test did not call `h.allowErrors()`: several services swallow failures and return empty lists, which would otherwise look like "no data".
- New tests: every test names the business rule or the past bug it guards. Use real models for anything that queries Mongo (mock chains hide wrong filters, wrong casting and the soft-delete plugin); mock only when the call shape itself is the contract.
- Skeleton of a new integration spec (`src/modules/<module>/services/<area>.int.spec.ts`; the file name must end in `.int.spec.ts` so `test:unit` skips it). Put the rule in the `it` title, read results back with `h.fx.raw` / `h.fx.storedPayments` (no Mongoose casting), and call `h.allowErrors()` only in a test that expects the service to log a failure (a 400 / 404 / 500 path):

  ```ts
  import { useHarness } from '@test/support/harness';
  import { freezeToday } from '@test/support/dates';

  // One line: the area and the business rule this file guards.
  describe('AMC payments job (OrderService.updateAMCPayments)', () => {
    const h = useHarness(); // once, at the top level: boots mongod, resets every test
    beforeEach(() => freezeToday('2026-12-09')); // only if the rule depends on today; AFTER useHarness()

    it('adds the next cycle once the last payment has ended', async () => {
      const client = await h.fx.client();
      const order = await h.fx.order(client); // base cost 1,000,000, AMC 20%
      const amc = await h.fx.amc(client, order, [
        h.fx.amcPayment('2025-04-01', '2026-04-01', 'paid', 200_000),
      ]);

      const result = await h.orderService.updateAMCPayments();

      expect(result).toMatchObject({ updated: 1, errors: 0 });
      expect(await h.fx.storedPayments(amc)).toHaveLength(2); // read back raw
    });

    it('answers 404 for an order that has no AMC', async () => {
      h.allowErrors(); // the service logs this failure; without this call the test fails
      const client = await h.fx.client();
      const order = await h.fx.order(client); // no h.fx.amc(...)

      await expect(
        h.orderService.getAmcReviewByOrderId(String(order._id)),
      ).rejects.toMatchObject({ status: 404 });
    });
  });
  ```

- Reminder throttle (`ReminderService.shouldSkipReminder`): the same reminder is sent again only when its last send (`updatedAt`, bumped on every re-send) is **more than 7 whole days** ago: `floor(days) <= 7` skips, so 7.5 days stays quiet and the next send is after 8 days. `reminder.int.spec.ts` pins this; write new expectations with "8 whole days", not "7 days".
- Client: `cd client && npm test` (`node --test` on `src/lib/*.test.mjs`, under 1 s); put logic that needs testing in import-free modules under `src/lib/`.
