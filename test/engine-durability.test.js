'use strict';

/**
 * Regression tests for the durable write path (v0.1.20 reliability pass).
 *
 * Before this pass, a failed `createRecord`/`updateRecord` call had no retry
 * at all: the session's data was silently and permanently lost (a completed
 * session whose create never confirmed was discarded outright on its next
 * close, and the history mark would later jump past its device-history event
 * too, on the next successful close in the OLD code). Now every write is
 * persisted to the store before it's attempted and retried with backoff, and
 * a crash/forced-quit mid-write resumes on the next launch instead of losing
 * the session.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Store } = require('../src/main/store');
const { SyncEngine } = require('../src/main/sync/engine');

function makeMapper() {
  return {
    isTrackable: () => true,
    trackableReason: () => null,
    buildHoursFields: (facet, startMs) => ({ start: new Date(startMs).toISOString(), facet }),
    endFields: (endMs) => ({ end: new Date(endMs).toISOString() }),
    forFacet: () => ({
      adventureId: 'adv',
      adventureName: 'Adv',
      billableRoleName: null,
      deliverableName: null,
      hourType: 'X',
      status: 'Active',
      billableRoleId: 'r',
    }),
    timeflipRecordId: 'tf1',
    lastLoadedMs: Date.now(),
    assigneeUserId: 'usr1',
    ownerWarning: () => null,
    faceMap: new Map([[5, {}]]),
  };
}

function retryableError(msg) {
  const e = new Error(msg || 'network blip');
  e.retryable = true;
  return e;
}
function nonRetryableError(msg) {
  const e = new Error(msg || 'rejected (not retryable)');
  e.retryable = false;
  return e;
}

/** A fake AirtableClient whose create/update can be made to fail N times
 * before succeeding, so the engine's own retry loop can be exercised. */
function makeFlakyAirtable({
  failCreateTimes = 0,
  failUpdateTimes = 0,
  createErr = retryableError,
  updateErr = retryableError,
} = {}) {
  let createAttempts = 0;
  let updateAttempts = 0;
  const created = [];
  const updated = [];
  return {
    created,
    updated,
    createRecord: async (table, fields) => {
      createAttempts++;
      if (createAttempts <= failCreateTimes) throw createErr(`create attempt ${createAttempts}`);
      const id = 'rec' + (created.length + 1);
      created.push({ table, fields, id });
      return { id };
    },
    updateRecord: async (table, id, fields) => {
      updateAttempts++;
      if (updateAttempts <= failUpdateTimes) throw updateErr(`update attempt ${updateAttempts}`);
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

function makeCfg() {
  return {
    airtable: {
      tables: { hoursTarget: 'tblHours', timeflip: 'tblTF' },
      fields: { timeflip: { currentFace: 'fldCF' } },
    },
    tracking: {
      minSessionSeconds: 1,
      reconcileIntervalMinutes: 999,
      historyDurationLittleEndian: true,
      // Near-instant backoff so failure-injection tests don't sit around for
      // real minutes — production uses the engine's own defaults.
      writeRetryMinMs: 1,
      writeRetryMaxMs: 5,
    },
  };
}

function tmpStore() {
  const file = path.join(os.tmpdir(), 'tf-store-' + Math.random().toString(36).slice(2) + '.json');
  return { store: new Store(file), file };
}

async function testCreateRetriesThenSucceeds() {
  const { store, file } = tmpStore();
  const mapper = makeMapper();
  const at = makeFlakyAirtable({ failCreateTimes: 2 });
  const eng = new SyncEngine({ device: makeDevice(), mapper, store, airtable: at, cfg: makeCfg() });

  const t0 = Date.now() - 60000;
  const session = { facet: 5, startMs: t0, airtableRecordId: null, pendingEndMs: null, skipHistoryMark: false, closed: false };
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.setOpenSession(eng._sessionSnapshot(session));

  await eng._ensureSessionWritten(session);

  assert.strictEqual(at.created.length, 1, 'eventually creates exactly one record');
  assert.strictEqual(session.airtableRecordId, at.created[0].id);
  assert.strictEqual(store.openSession.airtableRecordId, at.created[0].id, 'store reflects the confirmed id');
  assert.strictEqual(eng.writeStatus, 'ok');
  fs.unlinkSync(file);
  console.log('  ok: create retries past transient failures without losing the session');
}

async function testCloseRetriesThenSucceeds() {
  const { store, file } = tmpStore();
  const mapper = makeMapper();
  const at = makeFlakyAirtable({ failUpdateTimes: 2 });
  const eng = new SyncEngine({ device: makeDevice({ head: 7 }), mapper, store, airtable: at, cfg: makeCfg() });

  const t0 = Date.now() - 60000;
  const session = { facet: 5, startMs: t0, airtableRecordId: 'rec1', pendingEndMs: null, skipHistoryMark: false, closed: false };
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.setOpenSession(eng._sessionSnapshot(session));

  await eng._closeCurrent(Date.now());
  await eng._writeChain; // the close is enqueued, not awaited by _closeCurrent itself

  assert.strictEqual(at.updated.length, 1, 'eventually writes exactly one End update');
  assert.strictEqual(session.closed, true);
  assert.strictEqual(store.lastEventNumber, 7, 'mark advanced only after the close was confirmed');
  assert.strictEqual(store.markAdvancePending, false);
  assert.strictEqual(store.openSession, null, 'cleared once confirmed');
  assert.strictEqual(eng.writeStatus, 'ok');
  fs.unlinkSync(file);
  console.log('  ok: close retries past transient failures, mark advances only once confirmed');
}

async function testCloseRequestedWhileCreateStillRetrying() {
  const { store, file } = tmpStore();
  const mapper = makeMapper();
  const at = makeFlakyAirtable({ failCreateTimes: 2 });
  const eng = new SyncEngine({ device: makeDevice({ head: 3 }), mapper, store, airtable: at, cfg: makeCfg() });

  const t0 = Date.now() - 60000;
  const session = { facet: 5, startMs: t0, airtableRecordId: null, pendingEndMs: null, skipHistoryMark: false, closed: false };
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.setOpenSession(eng._sessionSnapshot(session));

  // Kick off the create (still retrying)...
  eng._enqueueWrite(() => eng._ensureSessionWritten(session));
  // ...and close the face before it resolves, exactly like a quick flip during an outage.
  await eng._closeCurrent(Date.now() + 5000);
  await eng._writeChain;

  assert.strictEqual(at.created.length, 1, 'exactly one create, no duplicate');
  assert.strictEqual(at.updated.length, 1, 'the close was applied once the create finally landed');
  assert.strictEqual(session.closed, true);
  assert.strictEqual(store.openSession, null);
  fs.unlinkSync(file);
  console.log('  ok: a close requested mid-retry is applied once the create lands, nothing dropped or duplicated');
}

async function testRestartRecoversPendingCreate() {
  const mapper = makeMapper();
  const { store, file } = tmpStore();
  const t0 = Date.now() - 60000;

  // Simulate a crash/forced-quit right after a session was decided (past
  // minSessionSeconds) but before its create was ever confirmed — exactly
  // the state _beginSession persists before attempting the Airtable call.
  store.setOpenSession({ facet: 5, startMs: t0, airtableRecordId: null, pendingEndMs: null });

  // --- restart: fresh engine, same store, same face still up ---
  const at2 = makeFlakyAirtable();
  const eng2 = new SyncEngine({ device: makeDevice({ lastFacet: 5 }), mapper, store, airtable: at2, cfg: makeCfg() });
  eng2.deviceFacet = 5;
  await eng2._recoverOpenSession();
  await eng2._writeChain;

  assert.strictEqual(at2.created.length, 1, 'the pending create is finished on the next launch');
  assert.strictEqual(
    at2.created[0].fields.start,
    new Date(t0).toISOString(),
    'the ORIGINAL start time is preserved, not the restart time'
  );
  fs.unlinkSync(file);
  console.log('  ok: a create still pending when the app quits is finished on the next launch with the original start time');
}

async function testNonRetryableStopsAutoRetryThenRecoversOnDemand() {
  const { store, file } = tmpStore();
  const mapper = makeMapper();
  const at = makeFlakyAirtable({ failCreateTimes: 1, createErr: nonRetryableError });
  const eng = new SyncEngine({ device: makeDevice(), mapper, store, airtable: at, cfg: makeCfg() });

  const t0 = Date.now() - 60000;
  const session = { facet: 5, startMs: t0, airtableRecordId: null, pendingEndMs: null, skipHistoryMark: false, closed: false };
  eng.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  store.setOpenSession(eng._sessionSnapshot(session));

  await eng._ensureSessionWritten(session);

  assert.strictEqual(at.created.length, 0, 'a non-retryable error does not create anything');
  assert.strictEqual(eng.writeStatus, 'blocked', 'stops auto-retrying and surfaces the problem');
  assert.notStrictEqual(store.openSession, null, 'the session is NOT lost — still durably pending');

  // The "fix" is simulated by the underlying create now succeeding on its
  // next attempt; something (reconnect / reconcile tick) calls the trigger.
  eng._retryBlockedWrites();
  await eng._writeChain;

  assert.strictEqual(at.created.length, 1, 'retried and succeeded once re-triggered');
  assert.strictEqual(eng.writeStatus, 'ok');
  fs.unlinkSync(file);
  console.log(
    '  ok: a non-retryable error stops auto-retry and surfaces it, but nothing is lost and it recovers on the next trigger'
  );
}

(async () => {
  await testCreateRetriesThenSucceeds();
  await testCloseRetriesThenSucceeds();
  await testCloseRequestedWhileCreateStillRetrying();
  await testRestartRecoversPendingCreate();
  await testNonRetryableStopsAutoRetryThenRecoversOnDemand();
  console.log('engine-durability.test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
