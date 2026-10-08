'use strict';

const assert = require('assert');
const { trayStatus } = require('../src/main/trayIcon');

const base = { connected: true, paused: false, tracking: false, currentFacet: 0, writeStatus: 'ok' };

assert.strictEqual(trayStatus(base, false).color, 'grey', 'unconfigured app shows grey');
assert.strictEqual(trayStatus({ ...base, connected: false, bleState: 'scanning' }, true).color, 'red');
assert.strictEqual(trayStatus({ ...base, paused: true }, true).color, 'amber');
assert.strictEqual(trayStatus({ ...base, currentFacet: 5 }, true).color, 'blue', 'connected but not tracking');

const tracking = trayStatus({ ...base, tracking: true, currentFacet: 5, adventureName: 'Acme' }, true);
assert.strictEqual(tracking.color, 'green');
assert.ok(tracking.text.includes('Acme'), 'tooltip names the adventure being tracked');

// A stuck Airtable save outranks every other state.
assert.strictEqual(trayStatus({ ...base, tracking: true, writeStatus: 'retrying' }, true).color, 'amber');
assert.strictEqual(trayStatus({ ...base, tracking: true, writeStatus: 'blocked' }, true).color, 'red');
assert.strictEqual(trayStatus({ ...base, connected: false, writeStatus: 'blocked' }, true).color, 'red');

console.log('tray-status.test.js: all assertions passed');
