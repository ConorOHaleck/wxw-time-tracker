'use strict';

/**
 * Regression tests for duplicate Hours entries.
 *
 * The bug (shipped, seen on Alyssa's Mac): a session closed on BLE disconnect
 * skips advancing the history high-water mark. If the app then quits before
 * reconnecting, the next launch's reconcile re-imported that already-written
 * session from the die's onboard history — a duplicate.
 *
 * The fix: a disconnect (or a failed head read) sets markAdvancePending; the
 * next startup skips the mark past those events instead of backfilling them.
 * Since v0.1.22 a disconnect also leaves the entry's End blank rather than
 * guessing one — the dedup guarantee is unchanged.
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
    forFacet: () => ({ adventureId: 'adv', adventureName: 'Adv', billableRoleName: null,
      deliverableName: null, hourType: 'X', status: 'Active', billableRoleId: 'r' }),
    timeflipRecordId: 'tf1',
    lastLoadedMs: Date.now(),
    assigneeUserId: 'usr1',
    ownerWarning: () => null,
    faceMap: new Map([[5, {}]]),
  };
}

function makeAirtable() {
  const created = [];
  const updated = [];
  return {
    created,
    updated,
    listRecords: async () => [],
    createRecord: async (table, fields) => {
      const id = 'rec' + (created.length + 1);
      created.push({ table, fields, id });
      return { id };
    },
    updateRecord: async (table, id, fields) => {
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

const cfg = {
  airtable: {
    tables: { hoursTarget: 'tblHours', timeflip: 'tblTF' },
    fields: {
      timeflip: { currentFace: 'fldCF' },
      hours: { name: 'fN', start: 'fS', end: 'fE', adventure: 'fA', payPeriodRange: 'fP' },
    },
  },
  tracking: { minSessionSeconds: 1, reconcileIntervalMinutes: 999, historyDurationLittleEndian: true },
};

function tmpStore() {
  const file = path.join(os.tmpdir(), 'tf-store-' + Math.random().toString(36).slice(2) + '.json');
  return { store: new Store(file), file };
}

async function testNoDuplicateAfterDisconnectRestart() {
  const { store, file } = tmpStore();
  const mapper = makeMapper();
  const t0 = Date.now() - 300000; // session started 5 min ago

  // --- run 1: a live record exists, then the Bluetooth link drops ---
  const at1 = makeAirtable();
  const eng1 = new SyncEngine({ device: makeDevice(), mapper, store, airtable: at1, cfg });
  eng1.trackingSince = t0;
  eng1._everReady = true;
  const session = eng1._newSession(5, t0);
  eng1.current = { facet: 5, startMs: t0, tracked: true, createTimer: null, session };
  await eng1._ensureSessionWritten(session); // performs the create
  eng1._onStatus('disconnected');
  await eng1._writeChain; // the abandon is enqueued
  assert.strictEqual(at1.updated.length, 0, 'a disconnect must NOT guess an End time');
  assert.strictEqual(store.markAdvancePending, true, 'disconnect must flag markAdvancePending');
  assert.strictEqual(store.lastEventNumber, -1, 'disconnect must not advance the mark');

  // --- run 2: restart. The die now has that session in history as event 0 ---
  const historyRec = { eventNumber: 0, facet: 5, paused: false, startMs: t0, durationSeconds: 100, endMs: t0 + 100000 };
  const at2 = makeAirtable();
  const eng2 = new SyncEngine({ device: makeDevice({ head: 0, history: [historyRec] }), mapper, store, airtable: at2, cfg });
  await eng2._onReady();
  await eng2.stop();

  assert.strictEqual(at2.created.length, 0, 'restart must NOT re-import the disconnect-abandoned session (duplicate)');
  assert.strictEqual(store.markAdvancePending, false, 'flag cleared after skipping the mark forward');
  assert.strictEqual(store.lastEventNumber, 0, 'mark advanced past the already-written session');
  fs.unlinkSync(file);
  console.log('  ok: no duplicate after disconnect + restart');
}

async function testBackfillStillWorksOnCleanRestart() {
  const { store, file } = tmpStore();
  const mapper = makeMapper();
  const t0 = Date.now() - 300000;

  // Fresh store (markAdvancePending=false): a session the die recorded while the
  // app was cleanly closed SHOULD be backfilled.
  const session = { eventNumber: 0, facet: 5, paused: false, startMs: t0, durationSeconds: 100, endMs: t0 + 100000 };
  const at = makeAirtable();
  const eng = new SyncEngine({ device: makeDevice({ head: 0, history: [session] }), mapper, store, airtable: at, cfg });
  await eng._onReady();
  await eng.stop();

  assert.strictEqual(at.created.length, 1, 'clean restart must still backfill an app-closed session');
  assert.strictEqual(store.lastEventNumber, 0, 'mark advanced after backfill');
  fs.unlinkSync(file);
  console.log('  ok: clean restart still backfills app-closed time');
}

(async () => {
  await testNoDuplicateAfterDisconnectRestart();
  await testBackfillStillWorksOnCleanRestart();
  console.log('engine-dedup.test.js: all assertions passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
