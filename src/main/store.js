'use strict';

const fs = require('fs');
const path = require('path');
const log = require('./util/logger');

/**
 * Durable local state, persisted as JSON. Survives app restarts so we never
 * double-write history and can finalize a session that was open when the app
 * was last closed.
 *
 * Shape:
 *   {
 *     lastEventNumber: number,   // high-water mark of handled device history events
 *     markAdvancePending: bool,  // a record was written but the mark couldn't be
 *                                // advanced past it (disconnect / failed head read);
 *                                // next startup must skip past it, not re-import it
 *     sessions: [{               // Hours entries whose write isn't finished yet
 *       airtableRecordId,        // null until the create is confirmed written
 *       facet, startMs,
 *       pendingEndMs,            // set when a close was requested but not yet
 *                                // confirmed written; null otherwise
 *       abandoned, abandonReason // End deliberately withheld (we lost track)
 *     }]
 *   }
 *
 * A session is persisted as soon as it's decided (past minSessionSeconds),
 * before the Airtable call is attempted — not after it succeeds — so a crash
 * or forced quit mid-write never loses it; the next startup finds it here and
 * resumes the write. It's a list, not a single slot, so a session still
 * waiting on its closing write (an outage) isn't overwritten by the next one.
 *
 *   lastAliveMs: number | 0      // heartbeat, so a restart knows how long the app was gone
 *   needsEnd: [{                 // entries deliberately left without an End time because
 *     recordId, startMs,         // the app lost track of when they ended; shown to the
 *     facet, label, reason,      // user until dismissed (capped)
 *     atMs
 *   }]
 */
const NEEDS_END_CAP = 25;
const sameSession = (a, b) => a.startMs === b.startMs && a.facet === b.facet;

class Store {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = {
      lastEventNumber: -1,
      markAdvancePending: false,
      sessions: [],
      lastAliveMs: 0,
      needsEnd: [],
    };
    this._load();
  }

  _load() {
    try {
      if (fs.existsSync(this.filePath)) {
        const saved = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
        // state.json written before sessions became a list held one `openSession`.
        if (saved.openSession && !Array.isArray(saved.sessions)) saved.sessions = [saved.openSession];
        delete saved.openSession;
        this.data = Object.assign(this.data, saved);
        log.info('store: loaded', this.filePath);
      }
    } catch (err) {
      log.error('store: failed to load, starting fresh', err.message);
    }
  }

  _save() {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fs.writeFileSync(this.filePath, JSON.stringify(this.data, null, 2));
    } catch (err) {
      log.error('store: failed to save', err.message);
    }
  }

  get lastEventNumber() {
    return this.data.lastEventNumber;
  }

  setLastEventNumber(n) {
    if (n > this.data.lastEventNumber) {
      this.data.lastEventNumber = n;
      this._save();
    }
  }

  get markAdvancePending() {
    return this.data.markAdvancePending === true;
  }

  setMarkAdvancePending(pending) {
    const v = !!pending;
    if (this.data.markAdvancePending !== v) {
      this.data.markAdvancePending = v;
      this._save();
    }
  }

  get sessions() {
    return Array.isArray(this.data.sessions) ? this.data.sessions : [];
  }

  /** Insert or update the stored state of one unfinished session. */
  upsertSession(snapshot) {
    const list = this.sessions.filter((s) => !sameSession(s, snapshot));
    list.push(snapshot);
    this.data.sessions = list;
    this._save();
  }

  /** Forget a session once its write is fully resolved. */
  removeSession(session) {
    this.data.sessions = this.sessions.filter((s) => !sameSession(s, session));
    this._save();
  }

  get lastAliveMs() {
    return this.data.lastAliveMs || 0;
  }

  setLastAlive(ms) {
    this.data.lastAliveMs = ms;
    this._save();
  }

  get needsEnd() {
    return Array.isArray(this.data.needsEnd) ? this.data.needsEnd : [];
  }

  addNeedsEnd(entry) {
    const list = this.needsEnd.filter((e) => !(entry.recordId && e.recordId === entry.recordId));
    list.push(entry);
    this.data.needsEnd = list.slice(-NEEDS_END_CAP);
    this._save();
  }

  /** Attach the Airtable record id once a deliberately-open entry has been created. */
  setNeedsEndRecordId(startMs, facet, recordId) {
    const e = this.needsEnd.find((x) => x.startMs === startMs && x.facet === facet && !x.recordId);
    if (e) {
      e.recordId = recordId;
      this._save();
    }
  }

  clearNeedsEnd() {
    this.data.needsEnd = [];
    this._save();
  }
}

module.exports = { Store };
