'use strict';

/**
 * TimesheetLinker: finds an entry's Adventure Timesheet by Billable Role +
 * Adventure + Pay Period (the same key the base's own automation uses),
 * ignoring Duplicate timesheets, creating one only when none exists.
 */

const assert = require('assert');
const { TimesheetLinker } = require('../src/main/airtable/timesheets');
const { TABLES, FIELDS } = require('../src/main/defaults');

const rid = (n) => 'rec' + String(n).padStart(14, '0');
const PP = rid(1), ROLE = rid(2), ADV = rid(3);
const T = FIELDS.timesheets;

const cfg = {
  airtable: {
    tables: { payPeriods: TABLES.payPeriods, timesheets: TABLES.timesheets, billableRoles: TABLES.billableRoles, adventures: TABLES.adventures },
    fields: { payPeriods: FIELDS.payPeriods, timesheets: FIELDS.timesheets, billableRoles: FIELDS.billableRoles, adventures: FIELDS.adventures },
  },
};

/** An in-memory Airtable that understands exactly the queries the linker makes. */
function makeWorld({ timesheets = [], rival = null } = {}) {
  const w = {
    created: [],
    updated: [],
    ts: new Map(timesheets.map((t) => [t.id, t])), // id -> { id, dup, num, roleId, advId, ppId }
  };
  const inverse = (field) => {
    const pick = { [FIELDS.payPeriods.timesheets]: 'ppId', [FIELDS.billableRoles.timesheets]: 'roleId', [FIELDS.adventures.timesheets]: 'advId' }[field];
    return [...w.ts.values()].filter((t) => t[pick]).map((t) => t.id);
  };
  const own = { [FIELDS.payPeriods.timesheets]: PP, [FIELDS.billableRoles.timesheets]: ROLE, [FIELDS.adventures.timesheets]: ADV };
  const pickOf = { [FIELDS.payPeriods.timesheets]: 'ppId', [FIELDS.billableRoles.timesheets]: 'roleId', [FIELDS.adventures.timesheets]: 'advId' };
  w.at = {
    listRecords: async (table, { filterByFormula, fields }) => {
      if (table === TABLES.payPeriods && !filterByFormula) {
        return [{ id: PP, fields: { [FIELDS.payPeriods.range]: '11/1/2026-11/15/2026' } }];
      }
      const ids = [...(filterByFormula || '').matchAll(/RECORD_ID\(\)='(rec[A-Za-z0-9]+)'/g)].map((m) => m[1]);
      if (table === TABLES.timesheets) {
        return ids.map((id) => w.ts.get(id)).filter(Boolean).map((t) => ({
          id: t.id, fields: { [T.duplicate]: !!t.dup, [T.id]: t.num },
        }));
      }
      // A Pay Period / Billable Role / Adventure record asking for its inverse timesheet links.
      const field = fields[0];
      const key = pickOf[field];
      const mine = [...w.ts.values()].filter((t) => t[key] === own[field]).map((t) => t.id);
      return [{ id: ids[0], fields: { [field]: mine } }];
    },
    createRecord: async (table, fields) => {
      const id = rid(100 + w.created.length);
      w.created.push({ table, fields, id });
      w.ts.set(id, { id, dup: false, num: 50, roleId: ROLE, advId: ADV, ppId: PP });
      if (rival) w.ts.set(rival.id, rival); // someone else created one at the same moment
      return { id };
    },
    updateRecord: async (table, id, fields) => {
      w.updated.push({ table, id, fields });
      const t = w.ts.get(id);
      if (t && fields[T.duplicate]) t.dup = true;
      return {};
    },
  };
  void inverse;
  return w;
}

const key = { rangeText: '11/1/2026-11/15/2026', roleId: ROLE, adventureId: ADV, userId: 'usrX' };

async function testFindsExistingByIntersection() {
  const w = makeWorld({
    timesheets: [
      { id: rid(10), num: 7, roleId: ROLE, advId: ADV, ppId: PP },                      // the match
      { id: rid(11), num: 8, roleId: rid(9), advId: ADV, ppId: PP },                    // someone else's role
      { id: rid(12), num: 9, roleId: ROLE, advId: rid(8), ppId: PP },                   // another adventure
      { id: rid(13), num: 1, roleId: ROLE, advId: ADV, ppId: rid(7) },                  // another pay period
    ],
  });
  const r = await new TimesheetLinker(w.at, cfg).resolve(key);
  assert.strictEqual(r.timesheetId, rid(10), 'matched on role + adventure + pay period together');
  assert.strictEqual(r.payPeriodId, PP);
  assert.strictEqual(w.created.length, 0, 'nothing created when one exists');
  console.log('  ok: finds the timesheet matching role + adventure + pay period');
}

async function testSkipsDuplicatesAndKeepsLowestId() {
  const w = makeWorld({
    timesheets: [
      { id: rid(10), num: 7, roleId: ROLE, advId: ADV, ppId: PP },
      { id: rid(11), num: 3, roleId: ROLE, advId: ADV, ppId: PP },              // lowest live I.D.
      { id: rid(12), num: 1, dup: true, roleId: ROLE, advId: ADV, ppId: PP },   // lower, but retired
    ],
  });
  const r = await new TimesheetLinker(w.at, cfg).resolve(key);
  assert.strictEqual(r.timesheetId, rid(11), 'ignores Duplicate-marked timesheets; lowest live I.D. wins');
  console.log('  ok: ignores Duplicate timesheets and keeps the lowest I.D. like the base automation');
}

async function testCreatesWhenMissingWithTheAutomationsFields() {
  const w = makeWorld();
  const r = await new TimesheetLinker(w.at, cfg).resolve(key);
  assert.strictEqual(w.created.length, 1, 'creates the timesheet when none exists');
  assert.deepStrictEqual(w.created[0].fields, {
    [T.billableRole]: [ROLE],
    [T.adventure]: [ADV],
    [T.payPeriod]: [PP],
    [T.name]: { id: 'usrX' },
  }, 'same fields the daily automation sets (no Hours link; the entry is linked from its own side)');
  assert.strictEqual(r.timesheetId, w.created[0].id);
  assert.strictEqual(r.created, true);
  console.log("  ok: creates a missing timesheet with the automation's fields");
}

async function testConvergesWhenAnotherCreatedOneAtTheSameTime() {
  const rival = { id: rid(20), num: 2, roleId: ROLE, advId: ADV, ppId: PP }; // lower I.D. than ours (50)
  const w = makeWorld({ rival });
  const r = await new TimesheetLinker(w.at, cfg).resolve(key);
  assert.strictEqual(r.timesheetId, rid(20), 'converges on the lowest I.D.');
  assert.strictEqual(r.created, false);
  assert.ok(w.updated.some((u) => u.id === w.created[0].id && u.fields[T.duplicate] === true),
    "ours is retired as a Duplicate for the base's own cleanup");
  console.log('  ok: a race with the daily automation converges on one timesheet, retiring ours as Duplicate');
}

async function testUnresolvableReturnsNull() {
  const w = makeWorld();
  const linker = new TimesheetLinker(w.at, cfg);
  assert.strictEqual(await linker.resolve({ ...key, rangeText: '1/1/2099-1/15/2099' }), null, 'unknown pay period');
  assert.strictEqual(await linker.resolve({ ...key, roleId: null }), null, 'no billable role');
  assert.strictEqual(await linker.resolve({ ...key, adventureId: null }), null, 'no adventure');
  assert.strictEqual(w.created.length, 0, 'never creates a timesheet it cannot fully key');
  console.log('  ok: leaves entries it cannot fully key to the base automations');
}

(async () => {
  await testFindsExistingByIntersection();
  await testSkipsDuplicatesAndKeepsLowestId();
  await testCreatesWhenMissingWithTheAutomationsFields();
  await testConvergesWhenAnotherCreatedOneAtTheSameTime();
  await testUnresolvableReturnsNull();
  console.log('timesheets.test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
