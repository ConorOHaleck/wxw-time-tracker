'use strict';

/**
 * Regression tests for the durable write path (v0.1.20 reliability pass) and
 * the restart rule (v0.1.22).
 *
 * A failed `createRecord`/`updateRecord` must retry (never silently drop the
 * session), a crash/forced-quit mid-write must resume on the next launch, and
 * on restart the app only carries on with an open entry if it can vouch for
 * the time that passed — otherwise it leaves the End blank and flags it.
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
    listRecords: async () => [],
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
      fields: {
        timeflip: { currentFace: 'fldCF' },
        hours: { name: 'fN', start: 'fS', end: 'fE', adventure: 'fA', payPeriodRange: 'fP' },
      },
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

/** An engine whose current session is already tracked and persisted, as _beginSession's timer would leave it. */
function engineWithSession({ at, device, store, airtableRecordId = null, startMs }) {
  const eng = new SyncEngine({ device: device || makeDevice(), mapper: makeMapper(), store, airtable: at, cfg: makeCfg() });
  const session = eng._newSession(5, startMs, { airtableRecordId });
  eng.current = { facet: 5, startMs, tracked: true, createTimer: null, session };
  store.upsertSession(eng._sessionSnapshot(session));
  return { eng, session };
}

async function testCreateRetriesThenSucceeds() {
  const { store, file } = tmpStore();
  const at = makeFlakyAirtable({ failCreateTimes: 2 });
  const { eng, session } = engineWithSession({ at, store, startMs: Date.now() - 60000 });

  await eng._ensureSessionWritten(session);

  assert.strictEqual(at.created.length, 1, 'eventually creates exactly one record');
  assert.strictEqual(session.airtableRecordId, at.created[0].id);
  assert.strictEqual(store.sessions[0].airtableRecordId, at.created[0].id, 'store reflects the confirmed id');
  assert.strictEqual(eng.writeStatus, 'ok');
  fs.unlinkSync(file);
  console.log('  ok: create retries past transient failures without losing the session');
}

async function testCloseRetriesThenSucceeds() {
  const { store, file } = tmpStore();
  const at = makeFlakyAirtable({ failUpdateTimes: 2 });
  const { eng, session } = engineWithSession({
    at, store, device: makeDevice({ head: 7 }), airtableRecordId: 'rec1', startMs: Date.now() - 60000,
  });

  await eng._closeCurrent(Date.now());
  await eng._writeChain; // the close is enqueued, not awaited by _closeCurrent itself

  assert.strictEqual(at.updated.length, 1, 'eventually writes exactly one End update');
  assert.strictEqual(session.closed, true);
  assert.strictEqual(store.lastEventNumber, 7, 'mark advanced only after the close was confirmed');
  assert.strictEqual(store.markAdvancePending, false);
  assert.strictEqual(store.sessions.length, 0, 'cleared once confirmed');
  assert.strictEqual(eng.writeStatus, 'ok');
  fs.unlinkSync(file);
  console.log('  ok: close retries past transient failures, mark advances only once confirmed');
}

async function testCloseRequestedWhileCreateStillRetrying() {
  const { store, file } = tmpStore();
  const at = makeFlakyAirtable({ failCreateTimes: 2 });
  const { eng, session } = engineWithSession({ at, store, device: makeDevice({ head: 3 }), startMs: Date.now() - 60000 });

  // Kick off the create (still retrying)...
  eng._enqueueWrite(() => eng._ensureSessionWritten(session));
  // ...and close the face before it resolves, exactly like a quick flip during an outage.
  await eng._closeCurrent(Date.now() + 5000);
  await eng._writeChain;

  assert.strictEqual(at.created.length, 1, 'exactly one create, no duplicate');
  assert.strictEqual(at.updated.length, 1, 'the close was applied once the create finally landed');
  assert.strictEqual(session.closed, true);
  assert.strictEqual(store.sessions.length, 0);
  fs.unlinkSync(file);
  console.log('  ok: a close requested mid-retry is applied once the create lands, nothing dropped or duplicated');
}

async function testPendingCloseSurvivesNextSession() {
  const { store, file } = tmpStore();
  const at = makeFlakyAirtable();
  const t0 = Date.now() - 120000;
  // Session A is closed (End pending, e.g. during an outage)...
  store.upsertSession({ facet: 5, startMs: t0, airtableRecordId: 'recA', pendingEndMs: t0 + 60000 });
  // ...and the next session B is persisted afterwards. B must not overwrite A.
  store.upsertSession({ facet: 6, startMs: t0 + 61000, airtableRecordId: null, pendingEndMs: null });
  assert.strictEqual(store.sessions.length, 2, 'both unfinished sessions are kept');
  assert.strictEqual(store.sessions[0].pendingEndMs, t0 + 60000, "A's pending End is not lost");
  fs.unlinkSync(file);
  console.log('  ok: a still-pending close is not overwritten by the next session');
}

async function testRestartResumesShortGapWhenDieUnchanged() {
  const { store, file } = tmpStore();
  const t0 = Date.now() - 60000;
  store.upsertSession({ facet: 5, startMs: t0, airtableRecordId: null, pendingEndMs: null });
  store.setLastEventNumber(0);
  store.setLastAlive(Date.now() - 10000); // app was gone 10s

  const at = makeFlakyAirtable();
  const eng = new SyncEngine({ device: makeDevice({ head: 0, lastFacet: 5 }), mapper: makeMapper(), store, airtable: at, cfg: makeCfg() });
  eng.deviceFacet = 5;
  await eng._recoverOpenSession();
  await eng._writeChain;

  assert.strictEqual(eng.current.session.abandoned, false, 'a quick relaunch with the die untouched carries on');
  assert.strictEqual(at.created.length, 1, 'the pending create is finished on the next launch');
  assert.strictEqual(
    at.created[0].fields.start,
    new Date(t0).toISOString(),
    'the ORIGINAL start time is preserved, not the restart time'
  );
  assert.strictEqual(store.needsEnd.length, 0, 'nothing to flag');
  fs.unlinkSync(file);
  console.log('  ok: a short relaunch with the die confirming no change resumes the same entry with its original start');
}

async function testRestartAfterLongGapLeavesEndBlank() {
  const { store, file } = tmpStore();
  const t0 = Date.now() - 3600000;
  store.upsertSession({ facet: 5, startMs: t0, airtableRecordId: 'recOpen', pendingEndMs: null });
  store.setLastEventNumber(0);
  store.setLastAlive(Date.now() - 20 * 60000); // gone 20 minutes

  const at = makeFlakyAirtable();
  const eng = new SyncEngine({ device: makeDevice({ head: 0, lastFacet: 5 }), mapper: makeMapper(), store, airtable: at, cfg: makeCfg() });
  eng.deviceFacet = 5; // same face still up, die unchanged — but too long to vouch for
  await eng._recoverOpenSession();
  await eng._writeChain;

  assert.strictEqual(eng.current, null, 'does not carry on with an entry it cannot vouch for');
  assert.strictEqual(at.updated.length, 0, 'NO End time is guessed');
  assert.strictEqual(store.needsEnd.length, 1, 'flagged so the person sets the End themselves');
  assert.strictEqual(store.needsEnd[0].recordId, 'recOpen');
  assert.strictEqual(store.sessions.length, 0, 'resolved as far as the app is concerned');
  fs.unlinkSync(file);
  console.log('  ok: after a long absence the open entry keeps a blank End and is flagged');
}

async function testRestartUsesDieHistoryWhenItWitnessedTheEnd() {
  const { store, file } = tmpStore();
  const t0 = Date.now() - 3600000;
  store.upsertSession({ facet: 5, startMs: t0, airtableRecordId: 'recOpen', pendingEndMs: null });
  store.setLastAlive(Date.now() - 30 * 60000);
  const history = [{ eventNumber: 0, facet: 5, paused: false, startMs: t0 + 1000, durationSeconds: 1800, endMs: t0 + 1801000 }];

  const at = makeFlakyAirtable();
  const eng = new SyncEngine({ device: makeDevice({ head: 0, history, lastFacet: 7 }), mapper: makeMapper(), store, airtable: at, cfg: makeCfg() });
  eng.deviceFacet = 7; // face changed while we were off
  await eng._recoverOpenSession();
  await eng._writeChain;

  assert.strictEqual(at.updated.length, 1, "the die's own record of the end is trusted");
  assert.strictEqual(at.updated[0].fields.end, new Date(t0 + 1801000).toISOString());
  assert.strictEqual(store.needsEnd.length, 0, 'nothing to flag');
  fs.unlinkSync(file);
  console.log("  ok: when the die's history witnessed the end, that End is written");
}

async function testRestartWithNoHistoryMatchLeavesEndBlank() {
  const { store, file } = tmpStore();
  const t0 = Date.now() - 3600000;
  store.upsertSession({ facet: 5, startMs: t0, airtableRecordId: 'recOpen', pendingEndMs: null });
  store.setLastAlive(Date.now() - 30 * 60000);

  const at = makeFlakyAirtable();
  const eng = new SyncEngine({ device: makeDevice({ head: 3, history: [], lastFacet: 7 }), mapper: makeMapper(), store, airtable: at, cfg: makeCfg() });
  eng.deviceFacet = 7; // face changed, and the die gives us nothing to match
  await eng._recoverOpenSession();
  await eng._writeChain;

  assert.strictEqual(at.updated.length, 0, 'no guessed End (the old code wrote End = Start here)');
  assert.strictEqual(store.needsEnd.length, 1);
  assert.strictEqual(store.markAdvancePending, true, 'reconcile will not re-import it as a second entry');
  fs.unlinkSync(file);
  console.log('  ok: no matching die history means a blank End and a flag, never a made-up time');
}

async function testNonRetryableStopsAutoRetryThenRecoversOnDemand() {
  const { store, file } = tmpStore();
  const at = makeFlakyAirtable({ failCreateTimes: 1, createErr: nonRetryableError });
  const { eng, session } = engineWithSession({ at, store, startMs: Date.now() - 60000 });

  await eng._ensureSessionWritten(session);

  assert.strictEqual(at.created.length, 0, 'a non-retryable error does not create anything');
  assert.strictEqual(eng.writeStatus, 'blocked', 'stops auto-retrying and surfaces the problem');
  assert.strictEqual(store.sessions.length, 1, 'the session is NOT lost — still durably pending');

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
  await testPendingCloseSurvivesNextSession();
  await testRestartResumesShortGapWhenDieUnchanged();
  await testRestartAfterLongGapLeavesEndBlank();
  await testRestartUsesDieHistoryWhenItWitnessedTheEnd();
  await testRestartWithNoHistoryMatchLeavesEndBlank();
  await testNonRetryableStopsAutoRetryThenRecoversOnDemand();
  console.log('engine-durability.test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
