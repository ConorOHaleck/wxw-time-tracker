'use strict';

/**
 * v0.1.22 policy tests:
 *  - one flip is one Hours entry, however many events/calls describe it
 *    (the v0.1.20 refactor wrote two on every connect)
 *  - creating an entry is idempotent: an existing record with the same person
 *    and exact Start is reused, never duplicated
 *  - the app never guesses an End: when it loses track it leaves the End blank
 *    and flags the entry; an End it actually witnessed is still written
 *  - entries are attached to their Pay Period + Adventure Timesheet at write
 *    time, without ever delaying or blocking the write itself
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Store } = require('../src/main/store');
const { SyncEngine } = require('../src/main/sync/engine');

const RANGE = '11/1/2026-11/15/2026';

function makeMapper({ userId = 'usrX' } = {}) {
  return {
    isTrackable: () => true,
    trackableReason: () => null,
    buildHoursFields: (facet, startMs) => ({ fS: new Date(startMs).toISOString(), facet }),
    endFields: (endMs) => ({ fE: new Date(endMs).toISOString() }),
    forFacet: () => ({
      adventureId: 'recAdv', adventureName: 'Adv', billableRoleId: 'recRole',
      billableRoleName: null, deliverableName: null, hourType: 'X', status: 'Active',
    }),
    hoursUserId: userId,
    timeflipRecordId: 'tf1',
    lastLoadedMs: Date.now(),
    assigneeUserId: 'usrX',
    ownerWarning: () => null,
    faceMap: new Map([[5, {}]]),
  };
}

function makeAirtable({ existing = [], failUpdate = null } = {}) {
  const created = [];
  const updated = [];
  return {
    created,
    updated,
    listRecords: async () => existing,
    createRecord: async (table, fields) => {
      const id = 'rec' + (created.length + 1);
      created.push({ table, fields, id });
      return { id, fields: { fP: RANGE } };
    },
    updateRecord: async (table, id, fields) => {
      if (failUpdate && failUpdate(fields)) throw new Error('boom');
      updated.push({ table, id, fields });
      return {};
    },
  };
}

function makeDevice({ head = -1, history = [], lastFacet = 0 } = {}) {
  const d = new EventEmitter();
  d.lastFacet = lastFacet;
  d.getLastEventNumber = async () => head;
  d.readHistory = async (start) => history.filter((r) => r.eventNumber >= start);
  return d;
}

function makeCfg(over = {}) {
  return {
    airtable: {
      tables: { hoursTarget: 'tblHours', timeflip: 'tblTF' },
      fields: {
        timeflip: { currentFace: 'fldCF' },
        hours: { name: 'fN', start: 'fS', end: 'fE', adventure: 'fA', payPeriodRange: 'fP', payPeriod: 'fPP', timesheet: 'fTS' },
      },
    },
    tracking: {
      minSessionSeconds: 0.05,
      reconcileIntervalMinutes: 999,
      historyDurationLittleEndian: true,
      writeRetryMinMs: 1,
      writeRetryMaxMs: 5,
      ...over,
    },
  };
}

function tmpStore() {
  const file = path.join(os.tmpdir(), 'tf-store-' + Math.random().toString(36).slice(2) + '.json');
  return { store: new Store(file), file };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The engine also (fire-and-forget) updates the TimeFlip table's Current Face on a flip; only Hours writes matter here.
const hoursUpdates = (at) => at.updated.filter((u) => u.table === 'tblHours');

function liveEngine({ at, store, device, timesheets, mapper } = {}) {
  const eng = new SyncEngine({
    device: device || makeDevice(), mapper: mapper || makeMapper(), store, airtable: at, cfg: makeCfg(),
    timesheets: timesheets === undefined ? null : timesheets,
  });
  return eng;
}

async function testBeginSessionIsIdempotent() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const eng = liveEngine({ at, store });
  await eng._beginSession(5, Date.now()); // what _onFacet does
  await sleep(15);
  await eng._beginSession(5, Date.now()); // what _onReady does later, same face
  await sleep(300);
  await eng._writeChain;
  assert.strictEqual(at.created.length, 1, 'one flip must be ONE Hours entry');
  await eng.stop();
  fs.unlinkSync(file);
  console.log('  ok: repeating _beginSession for the same face does not start a second entry');
}

async function testReadyAndFacetEventsMakeOneEntry() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const dev = makeDevice({ lastFacet: 5 });
  const eng = liveEngine({ at, store, device: dev });
  eng.start();
  // Exactly what the BLE bridge does on connect: 'ready', then 'facet' straight after.
  dev.emit('ready', {});
  dev.emit('facet', { facet: 5 });
  await sleep(400);
  await eng._writeChain;
  assert.strictEqual(at.created.length, 1, "the bridge's ready+facet pair must not double-write");
  await eng.stop();
  fs.unlinkSync(file);
  console.log('  ok: the ready + facet events on connect produce a single entry');
}

async function testCreateReusesExistingRecord() {
  const t0 = Date.now() - 60000;
  const mine = { id: 'recExisting', fields: { fS: new Date(t0).toISOString(), fN: { id: 'usrX' }, fA: ['recAdv'], fP: RANGE } };

  // Same person, exact same Start -> reuse, never a second payroll row.
  {
    const { store, file } = tmpStore();
    const at = makeAirtable({ existing: [mine] });
    const eng = liveEngine({ at, store });
    const session = eng._newSession(5, t0);
    eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
    await eng._ensureSessionWritten(session);
    assert.strictEqual(at.created.length, 0, 'an existing record for this person+Start is reused');
    assert.strictEqual(session.airtableRecordId, 'recExisting');
    assert.strictEqual(session.payPeriodRange, RANGE, 'pay period range is read from the existing record');
    fs.unlinkSync(file);
  }
  // A different person with the same Start is NOT the same entry.
  {
    const { store, file } = tmpStore();
    const other = { ...mine, fields: { ...mine.fields, fN: { id: 'usrSomeoneElse' } } };
    const at = makeAirtable({ existing: [other] });
    const eng = liveEngine({ at, store });
    const session = eng._newSession(5, t0);
    eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
    await eng._ensureSessionWritten(session);
    assert.strictEqual(at.created.length, 1, "someone else's entry never blocks creating mine");
    fs.unlinkSync(file);
  }
  console.log('  ok: creation reuses an existing record for the same person + exact Start, and only that');
}

async function testDisconnectLeavesEndBlankAndFlags() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const eng = liveEngine({ at, store });
  const t0 = Date.now() - 600000;
  const session = eng._newSession(5, t0, { airtableRecordId: 'recOpen' });
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.upsertSession(eng._sessionSnapshot(session));

  eng._onStatus('disconnected');
  await eng._writeChain;

  assert.strictEqual(at.updated.length, 0, 'the app must not write an End it is guessing');
  assert.strictEqual(eng.current, null);
  assert.strictEqual(store.needsEnd.length, 1, 'and must flag the entry');
  assert.strictEqual(store.needsEnd[0].recordId, 'recOpen');
  assert.strictEqual(store.needsEnd[0].label, 'Adv');
  assert.ok(eng.snapshot().needsEnd.length === 1, 'the flag reaches the UI snapshot');
  eng.dismissNeedsEnd();
  assert.strictEqual(eng.snapshot().needsEnd.length, 0, 'dismissing clears it');
  fs.unlinkSync(file);
  console.log('  ok: a disconnect leaves the End blank and flags the entry (dismissable)');
}

async function testDisconnectBeforeCreateStillCreatesTheEntry() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const eng = liveEngine({ at, store });
  const t0 = Date.now() - 600000;
  const session = eng._newSession(5, t0); // create not done yet
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.upsertSession(eng._sessionSnapshot(session));

  eng._onStatus('disconnected');
  await eng._writeChain;

  assert.strictEqual(at.created.length, 1, 'the witnessed Start is still recorded');
  assert.strictEqual(at.updated.length, 0, 'but with no End');
  assert.strictEqual(store.needsEnd[0].recordId, at.created[0].id, 'and the flag learns the record id');
  fs.unlinkSync(file);
  console.log('  ok: a drop before the create landed still records the Start, End blank, flag linked to the record');
}

async function testStalledProcessDoesNotTrustNow() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const eng = liveEngine({ at, store });
  const t0 = Date.now() - 600000;
  const session = eng._newSession(5, t0, { airtableRecordId: 'recOpen' });
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.upsertSession(eng._sessionSnapshot(session));

  eng._lastBeatMs = Date.now() - 10 * 60000; // the process was asleep for ~10 minutes
  await eng._onFacet(6);
  await eng._writeChain;

  assert.strictEqual(hoursUpdates(at).length, 0, 'a flip reported after the machine slept must not stamp "now" as the End');
  assert.strictEqual(store.needsEnd.length, 1);
  assert.strictEqual(eng.current.facet, 6, 'the new face is still tracked from now');
  await eng.stop();
  fs.unlinkSync(file);
  console.log('  ok: a facet event arriving after the app was asleep leaves the old End blank');
}

async function testWitnessedEndsAreStillWritten() {
  // A normal flip while the app is alive...
  {
    const { store, file } = tmpStore();
    const at = makeAirtable();
    const eng = liveEngine({ at, store });
    const t0 = Date.now() - 600000;
    const session = eng._newSession(5, t0, { airtableRecordId: 'recOpen' });
    eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
    store.upsertSession(eng._sessionSnapshot(session));
    await eng._onFacet(6);
    await eng._writeChain;
    assert.strictEqual(hoursUpdates(at).length, 1, 'a flip the app watched happen gets its End');
    assert.strictEqual(store.needsEnd.length, 0);
    await eng.stop();
    fs.unlinkSync(file);
  }
  // ...and a pause the person pressed.
  {
    const { store, file } = tmpStore();
    const at = makeAirtable();
    const eng = liveEngine({ at, store });
    const t0 = Date.now() - 600000;
    const session = eng._newSession(5, t0, { airtableRecordId: 'recOpen' });
    eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
    store.upsertSession(eng._sessionSnapshot(session));
    await eng.pause();
    await eng._writeChain;
    assert.strictEqual(at.updated.length, 1, 'a pause the person pressed gets its End');
    fs.unlinkSync(file);
  }
  console.log('  ok: Ends the app actually witnessed (a flip, a pause) are still written');
}

async function testLinksPayPeriodAndTimesheetAtWriteTime() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const calls = [];
  const timesheets = { resolve: async (a) => { calls.push(a); return { payPeriodId: 'recPP', timesheetId: 'recTS', created: false }; } };
  const eng = liveEngine({ at, store, timesheets });
  const t0 = Date.now() - 60000;
  const session = eng._newSession(5, t0);
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  await eng._ensureSessionWritten(session);
  await eng._linkChain;

  assert.deepStrictEqual(calls[0], { rangeText: RANGE, roleId: 'recRole', adventureId: 'recAdv', userId: 'usrX' },
    'matched on the entry\'s pay period, billable role and adventure');
  assert.deepStrictEqual(at.updated[0].fields, { fPP: ['recPP'], fTS: ['recTS'] }, 'the links are written to the entry');
  assert.strictEqual(session.linked, true);
  fs.unlinkSync(file);
  console.log('  ok: the entry is linked to its Pay Period and Adventure Timesheet at write time');
}

async function testLinkFailureNeverBlocksTheWrite() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const timesheets = { resolve: async () => { throw new Error('lookup exploded'); } };
  const eng = liveEngine({ at, store, timesheets, device: makeDevice({ head: 1 }) });
  const t0 = Date.now() - 60000;
  const session = eng._newSession(5, t0);
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.upsertSession(eng._sessionSnapshot(session));
  eng._enqueueWrite(() => eng._ensureSessionWritten(session));
  await eng._closeCurrent(Date.now());
  await eng._writeChain;
  await eng._linkChain;

  assert.strictEqual(at.created.length, 1);
  assert.strictEqual(at.updated.length, 1, 'the End is still written');
  assert.strictEqual(session.closed, true);
  assert.strictEqual(session.linked, false, 'linking just did not happen (the base automation is the backstop)');
  assert.strictEqual(eng.writeStatus, 'ok', 'and it is not reported as a failed save');
  fs.unlinkSync(file);
  console.log('  ok: a failing timesheet lookup never blocks or fails the write itself');
}

async function testNoLinkingInDevelopmentMode() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const eng = liveEngine({ at, store, timesheets: null }); // Development mode (Hours Testing)
  const t0 = Date.now() - 60000;
  const session = eng._newSession(5, t0);
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  await eng._ensureSessionWritten(session);
  await eng._linkChain;
  assert.strictEqual(at.updated.length, 0, 'Development mode never touches the payroll tables');
  fs.unlinkSync(file);
  console.log('  ok: Development mode never links into the payroll tables');
}

async function testReconcileBackfillsAreLinkedToo() {
  const { store, file } = tmpStore();
  const at = makeAirtable();
  const calls = [];
  const timesheets = { resolve: async (a) => { calls.push(a); return { payPeriodId: 'recPP', timesheetId: 'recTS', created: false }; } };
  const t0 = Date.now() - 300000;
  const history = [{ eventNumber: 0, facet: 5, paused: false, startMs: t0, durationSeconds: 100, endMs: t0 + 100000 }];
  const eng = liveEngine({ at, store, timesheets, device: makeDevice({ head: 0, history }) });
  await eng._onReady();
  await eng._linkChain;
  assert.strictEqual(at.created.length, 1);
  assert.strictEqual(calls.length, 1, 'a backfilled entry is linked like a live one');
  assert.ok(at.updated.some((u) => u.fields.fTS), 'and its timesheet link is written');
  await eng.stop();
  fs.unlinkSync(file);
  console.log('  ok: entries backfilled from the die history are linked too');
}

(async () => {
  await testBeginSessionIsIdempotent();
  await testReadyAndFacetEventsMakeOneEntry();
  await testCreateReusesExistingRecord();
  await testDisconnectLeavesEndBlankAndFlags();
  await testDisconnectBeforeCreateStillCreatesTheEntry();
  await testStalledProcessDoesNotTrustNow();
  await testWitnessedEndsAreStillWritten();
  await testLinksPayPeriodAndTimesheetAtWriteTime();
  await testLinkFailureNeverBlocksTheWrite();
  await testNoLinkingInDevelopmentMode();
  await testReconcileBackfillsAreLinkedToo();
  console.log('engine-policy.test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
