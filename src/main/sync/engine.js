'use strict';

const EventEmitter = require('events');
const log = require('../util/logger');
const { TABLES } = require('../defaults');
const { TimesheetLinker } = require('../airtable/timesheets');

// Backoff schedule for a durable write that Layer 1 (AirtableClient's own
// ~31s of retries) couldn't get through — e.g. a sustained outage, not a
// blip. Doubles from 3s up to a 5-minute ceiling, same shape as the BLE
// reconnect backoff in src/renderer/ble.js, and keeps retrying indefinitely
// for retryable errors: this is payroll data, so we never just give up on a
// transient failure.
const WRITE_RETRY_MIN_MS = 3000;
const WRITE_RETRY_MAX_MS = 5 * 60 * 1000;

// "Is the process itself alive?" heartbeat. If the app was suspended (lid
// closed, machine asleep, process frozen) the beat stops, and the next event
// finds a stale beat — so it knows it can't vouch for the time that passed.
const HEARTBEAT_MS = 5000;
const PERSIST_BEAT_EVERY = 3; // persist every 3rd beat (~15s) so a restart can measure its own downtime
const STALL_GAP_MS = 30 * 1000;
// A restart this short, with the die confirming the face never changed, is
// treated as continuous (a quick relaunch/update); anything longer isn't vouched for.
const RESUME_MAX_GAP_MS = 5 * 60 * 1000;
// How far a die-history event's start may drift from ours and still be "the same session".
const HISTORY_MATCH_MS = 120 * 1000;

/**
 * Ties the BLE device, the Airtable mapper, and the local store together.
 *
 * Two cooperating mechanisms, deliberately partitioned so they never
 * double-write the same session:
 *
 *  - LIVE: while connected, a flip closes the open Hours record (sets End) and,
 *    after `minSessionSeconds`, opens a new one (sets Start). Short nudges never
 *    create a record. Each close advances the history high-water mark past the
 *    just-completed event, so reconcile won't re-import it.
 *
 *  - RECONCILE: on connect and on an interval, pages the device's onboard
 *    history for events newer than the high-water mark that completed *before*
 *    live tracking began (i.e. while the app was closed or out of range) and
 *    backfills them. Going forward, live owns everything after connect.
 *
 * Two policies thread through both:
 *
 *  - DURABILITY. Once a session is real (past minSessionSeconds), its intent —
 *    start it, later end it at some time — is persisted to the local store
 *    *before* the corresponding Airtable call is attempted, and the history
 *    mark only advances *after* a write is confirmed. A transient failure
 *    retries with backoff instead of silently discarding the session; a crash
 *    mid-write resumes the same write on the next launch. Creation is
 *    idempotent: an existing record with the same person and exact Start is
 *    reused, never duplicated. See _ensureSessionWritten()/_recoverOpenSession().
 *
 *  - NEVER GUESS AN END. An End is written only when the app actually saw the
 *    session end (a flip, a pause) or the die's own history confirms it. When
 *    it loses track — the Bluetooth link dropped, the computer slept, the app
 *    restarted and can't vouch for the gap — it leaves the End blank and flags
 *    the entry (store.needsEnd) so the person notices and sets it themselves.
 *    See _abandonSession().
 *
 * Emits 'update' with a snapshot for the UI.
 */
class SyncEngine extends EventEmitter {
  constructor({ device, mapper, store, airtable, cfg, timesheets }) {
    super();
    this.device = device;
    this.mapper = mapper;
    this.store = store;
    this.at = airtable;
    this.cfg = cfg;
    this.hoursTable = cfg.airtable.tables.hoursTarget;
    this.histOpts = { durationLittleEndian: cfg.tracking.historyDurationLittleEndian };
    // Pay Period / Adventure Timesheet linking (production only; null otherwise).
    this.timesheets = timesheets !== undefined
      ? timesheets
      : cfg.airtable.linkTimesheets
        ? new TimesheetLinker(airtable, cfg)
        : null;
    // Overridable so tests aren't stuck waiting on real minutes.
    this._writeRetryMinMs = cfg.tracking.writeRetryMinMs ?? WRITE_RETRY_MIN_MS;
    this._writeRetryMaxMs = cfg.tracking.writeRetryMaxMs ?? WRITE_RETRY_MAX_MS;
    this._stallGapMs = cfg.tracking.stallGapMs ?? STALL_GAP_MS;
    this._resumeMaxGapMs = cfg.tracking.resumeMaxGapMs ?? RESUME_MAX_GAP_MS;

    this.trackingSince = 0;
    this.current = null; // { facet, startMs, tracked, createTimer, session }
    this.deviceFacet = 0;
    this.connected = false;
    this._reconcileTimer = null;
    this._reconciling = false;
    // Cleared once we've connected this run. Distinguishes the first connect
    // (recover + backfill legitimate past time) from a later reconnect after a
    // BLE drop (the gap is not billed; see _abandonSession).
    this._everReady = false;
    // True while _onReady is still recovering/reconciling. The bridge emits a
    // 'facet' event right after 'ready'; handling it mid-startup would start a
    // second session for the same flip, so it only records the face and lets
    // _onReady begin the session once it's done.
    this._initializing = false;
    // Manual pause from the UI. While paused, live tracking is suspended AND
    // reconcile is skipped, so the paused interval is never billed — not live,
    // and not backfilled from the die's onboard history later. In-memory only:
    // a fresh launch starts tracking normally.
    this.paused = false;
    this._stopped = false;
    this._heartbeatTimer = null;
    this._lastBeatMs = Date.now();
    this._beats = 0;

    // Serializes every durable Airtable write (create/close) through a single
    // chain, so overlapping flips can't race each other's create/close calls
    // or advance the history mark out of order. Never awaited by callers —
    // a write that's stuck retrying must not block live tracking of the next
    // session, so this always resolves quickly; the actual write happens in
    // the background.
    this._writeChain = Promise.resolve();
    // Pay Period / Timesheet linking runs beside the write chain, not in it: a
    // slow lookup must never delay closing an entry.
    this._linkChain = Promise.resolve();
    // 'ok' | 'retrying' | 'blocked' — surfaced to the UI so a sustained
    // Airtable outage is visible instead of silent.
    this.writeStatus = 'ok';
    this.writeStatusSince = null;
  }

  start() {
    this.device.on('ready', () => this._onReady().catch((e) => log.error('engine: onReady', e.message)));
    this.device.on('facet', ({ facet }) =>
      this._onFacet(facet).catch((e) => log.error('engine: onFacet', e.message))
    );
    this.device.on('status', ({ state }) => this._onStatus(state));
    this.device.on('error', (err) => this._emit({ error: err.message }));
    this._startHeartbeat();
  }

  // ---- liveness ----

  _startHeartbeat() {
    clearInterval(this._heartbeatTimer);
    this._lastBeatMs = Date.now();
    this._heartbeatTimer = setInterval(() => {
      this._lastBeatMs = Date.now();
      if (++this._beats % PERSIST_BEAT_EVERY === 0) this.store.setLastAlive(this._lastBeatMs);
    }, HEARTBEAT_MS);
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
  }

  /** True when the process went quiet for a long time (asleep/frozen), so
   * wall-clock "now" can't be trusted as the moment something actually happened. */
  _processStalled() {
    return Date.now() - this._lastBeatMs > this._stallGapMs;
  }

  // ---- device lifecycle ----

  async _onReady() {
    this._initializing = true;
    try {
      this.connected = true;
      this.trackingSince = Date.now();
      this.deviceFacet = this.device.lastFacet;

      if (this._everReady) {
        // Reconnect after a BLE drop. The session that was open when the link
        // dropped was left without an End (we don't know when it really ended)
        // and the disconnected gap is not billed. Mark everything the die
        // recorded during the gap as handled so reconcile can't back-bill it,
        // then start fresh below.
        await this._advanceMarkToHead();
      } else {
        this._everReady = true;
        // First connect this run: recover a session left open when the app last
        // closed.
        await this._recoverOpenSession();
        if (this.store.markAdvancePending) {
          // The previous run wrote (or was in the middle of writing) a session
          // it couldn't durably confirm the mark for. Skip past it rather than
          // re-derive exactly what's handled. Any still-unconfirmed write keeps
          // retrying in the background regardless (see _recoverOpenSession).
          log.info('engine: prior run left unmarked live sessions — advancing mark, skipping backfill');
          await this._advanceMarkToHead();
        } else {
          // Backfill anything the die recorded while the app was cleanly closed.
          await this._reconcile();
        }
      }

      // Begin the current live session if the device is sitting on a trackable
      // face — unless the user has tracking paused. (Idempotent: if recovery
      // resumed a session on this face, this is a no-op.)
      if (this.deviceFacet > 0 && !this.paused) {
        await this._beginSession(this.deviceFacet, Date.now());
      }

      this._scheduleReconcile();
      this._retryBlockedWrites();
    } finally {
      this._initializing = false;
    }
    this._emit();
  }

  _onStatus(state) {
    this.connected = state === 'ready';
    if (state === 'disconnected' || state === 'idle') {
      // We no longer know what the person is doing, and the link may have been
      // down for a while before we noticed (a closed lid reports the drop on
      // wake). So don't write an End we'd be guessing: leave the entry open and
      // flag it. A fresh session starts on reconnect; the disconnected gap is
      // not billed.
      if (!this.paused) {
        this._abandonCurrent('the Bluetooth connection dropped');
      } else {
        this._cancelPendingCreate();
      }
    }
    this._emit({ bleState: state });
  }

  // ---- live tracking ----

  async _onFacet(facet) {
    const stalled = this._processStalled();
    this._lastBeatMs = Date.now();
    this.deviceFacet = facet;
    log.info('engine: facet ->', facet);
    // Startup is still recovering; _onReady begins the session for the latest face.
    if (this._initializing) return;
    // Paused: reflect the face for display, but never open or close a session.
    if (this.paused) {
      this._emit();
      return;
    }
    if (stalled) {
      // We were asleep/frozen: this event may be arriving long after the flip
      // really happened, so "now" isn't a trustworthy End.
      this._abandonCurrent('the computer was asleep or the app was frozen when the face changed');
    } else {
      await this._closeCurrent(Date.now());
    }
    await this._beginSession(facet, Date.now());
    this._updateCurrentFace(facet); // fire-and-forget; for Airtable visibility
    this._emit();
  }

  /** Reflect the live face onto the TimeFlip record's Current Face field. */
  _updateCurrentFace(facet) {
    const recId = this.mapper.timeflipRecordId;
    const fieldId = this.cfg.airtable.fields.timeflip.currentFace;
    if (!recId || !fieldId) return;
    this.at
      .updateRecord(this.cfg.airtable.tables.timeflip, recId, { [fieldId]: facet })
      .catch((e) => log.warn('engine: could not update Current Face', e.message));
  }

  _newSession(facet, startMs, extra = {}) {
    return {
      facet,
      startMs,
      airtableRecordId: null,
      pendingEndMs: null,
      abandoned: false,
      abandonReason: null,
      payPeriodRange: null,
      linked: false,
      closed: false,
      ...extra,
    };
  }

  async _beginSession(facet, startMs) {
    const cur = this.current;
    if (cur && cur.facet === facet) {
      // Already tracking (or waiting out minSessionSeconds on) this exact face.
      // A second call for the same flip — the bridge's 'ready' and 'facet'
      // events both lead here on connect — must not start a second session.
      return;
    }
    if (cur) await this._closeCurrent(startMs); // never orphan a different face's session

    if (!this.mapper.isTrackable(facet)) {
      this.current = { facet, startMs, tracked: false, session: null, createTimer: null };
      log.info('engine: facet', facet, 'is not trackable (pause/idle/unmapped)');
      return;
    }
    // Defer creation until the session outlives minSessionSeconds (ignore
    // nudges). The session object exists from the moment of the flip, but
    // nothing is persisted or written until the timer fires — a sub-threshold
    // nudge is deliberately never tracked, durably or otherwise.
    const session = this._newSession(facet, startMs);
    const c = { facet, startMs, tracked: true, session, createTimer: null };
    this.current = c;
    const delayMs = this.cfg.tracking.minSessionSeconds * 1000;
    c.createTimer = setTimeout(() => {
      c.createTimer = null;
      if (this._stopped) return;
      // Persisted BEFORE the Airtable call is attempted: a crash or forced
      // quit from this point on resumes the write on next launch instead of
      // losing the session (see _recoverOpenSession).
      this.store.upsertSession(this._sessionSnapshot(session));
      this._enqueueWrite(() => this._ensureSessionWritten(session));
    }, delayMs);
  }

  /** End the current session at a moment we actually witnessed. */
  async _closeCurrent(endMs) {
    const c = this.current;
    this.current = null;
    if (!c) return;

    // Pending creation that never fired => nudge, write nothing.
    if (c.createTimer) {
      clearTimeout(c.createTimer);
      log.info('engine: facet', c.facet, 'was a sub-threshold nudge, discarded');
      return;
    }
    if (!c.tracked || !c.session) return;

    const session = c.session;
    session.pendingEndMs = endMs;
    // Flag the mark as unconfirmed the moment we decide to close, not after
    // the write lands. If the app crashes anywhere before this write is
    // confirmed, the next startup skips reconcile and jumps the mark to head
    // instead of racing to re-derive exactly what's already handled.
    this.store.setMarkAdvancePending(true);
    this.store.upsertSession(this._sessionSnapshot(session));

    const durationSec = (endMs - session.startMs) / 1000;
    if (durationSec < this.cfg.tracking.minSessionSeconds) {
      log.info(
        'engine: closing short session',
        session.airtableRecordId || '(pending create)',
        durationSec.toFixed(0),
        's'
      );
    }

    // Not awaited: a write stuck retrying must never block the next flip.
    this._enqueueWrite(() => this._ensureSessionWritten(session));
  }

  /** The current session ended at a moment we can't vouch for: leave its End blank. */
  _abandonCurrent(reason) {
    const c = this.current;
    this.current = null;
    if (!c) return;
    if (c.createTimer) {
      clearTimeout(c.createTimer);
      log.info('engine: facet', c.facet, 'was a sub-threshold nudge, discarded');
      return;
    }
    if (!c.tracked || !c.session) return;
    this._abandonSession(c.session, reason);
  }

  /**
   * Stop tracking a session WITHOUT writing an End. The entry still gets
   * created if it hasn't been (its Start was witnessed), but is left open on
   * purpose and flagged, so the person knows to set the End themselves rather
   * than trusting a time the app made up.
   */
  _abandonSession(session, reason) {
    session.abandoned = true;
    session.abandonReason = reason;
    // The die will record this session in its history; keep reconcile from
    // re-importing it as a second entry.
    this.store.setMarkAdvancePending(true);
    this.store.upsertSession(this._sessionSnapshot(session));
    const m = this.mapper.forFacet(session.facet);
    log.warn(
      'engine: lost track of face',
      session.facet,
      `(${reason}) — leaving the End blank for the person to set`
    );
    this.store.addNeedsEnd({
      recordId: session.airtableRecordId,
      startMs: session.startMs,
      facet: session.facet,
      label: (m && m.adventureName) || `Face ${session.facet}`,
      reason,
      atMs: Date.now(),
    });
    this._enqueueWrite(() => this._ensureSessionWritten(session));
    this._emit();
  }

  /** The person has seen the "needs an End time" notice. */
  dismissNeedsEnd() {
    this.store.clearNeedsEnd();
    this._emit();
    return this.snapshot();
  }

  _cancelPendingCreate() {
    if (this.current && this.current.createTimer) {
      clearTimeout(this.current.createTimer);
      this.current.createTimer = null;
    }
  }

  // ---- durable writes ----

  /** A plain, storable snapshot of a session's write state. */
  _sessionSnapshot(session) {
    return {
      facet: session.facet,
      startMs: session.startMs,
      airtableRecordId: session.airtableRecordId,
      pendingEndMs: session.pendingEndMs,
      abandoned: session.abandoned,
      abandonReason: session.abandonReason,
    };
  }

  _sessionFromStore(open) {
    return this._newSession(open.facet, open.startMs, {
      airtableRecordId: open.airtableRecordId ?? null,
      pendingEndMs: open.pendingEndMs ?? null,
      abandoned: !!open.abandoned,
      abandonReason: open.abandonReason || null,
    });
  }

  /** Chain a durable-write task after whatever's already in flight. Never
   * awaited by callers — see the _writeChain comment in the constructor. */
  _enqueueWrite(taskFn) {
    this._writeChain = this._writeChain.then(taskFn, taskFn);
    return this._writeChain;
  }

  _setWriteStatus(status) {
    if (this.writeStatus === status) return;
    this.writeStatus = status;
    this.writeStatusSince = status === 'ok' ? null : Date.now();
    this._emit();
  }

  /**
   * Retry `fn` with capped exponential backoff for as long as it keeps
   * failing with a retryable error (AirtableClient already absorbed the
   * first ~31s of transient failures — reaching here means a sustained
   * outage). Gives up only when `fn` throws a non-retryable error (a real
   * misconfiguration, not a network problem), so the app doesn't hammer a
   * dead token or missing table forever. A stopped engine stops retrying; the
   * unfinished session stays in the store for the next engine to recover.
   */
  async _retryUntilDone(fn, label) {
    let delay = this._writeRetryMinMs;
    for (;;) {
      if (this._stopped) return { ok: false, err: new Error('engine stopped') };
      try {
        const result = await fn();
        this._setWriteStatus('ok');
        return { ok: true, result };
      } catch (err) {
        if (err.retryable === false) {
          log.error(`engine: ${label} failed (not retryable):`, err.message);
          this._setWriteStatus('blocked');
          return { ok: false, err };
        }
        log.warn(`engine: ${label} failed, retrying in ${delay}ms:`, err.message);
        this._setWriteStatus('retrying');
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, this._writeRetryMaxMs);
      }
    }
  }

  /**
   * An existing Hours record for this person with exactly this Start, or null.
   * This is what makes creation idempotent: the same session written twice —
   * a retry after a response was lost, a restarted engine recovering a session
   * its predecessor already wrote — finds its own record instead of adding a
   * duplicate payroll row.
   */
  async _findExistingHours(startMs, facet) {
    const hf = this.cfg.airtable.fields.hours;
    const iso = new Date(startMs).toISOString();
    const fields = [hf.name, hf.start, hf.adventure];
    if (hf.payPeriodRange) fields.push(hf.payPeriodRange);
    const recs = await this.at.listRecords(this.hoursTable, {
      filterByFormula: `IS_SAME({${hf.start}}, '${iso}', 'second')`,
      fields,
    });
    const userId = this.mapper.hoursUserId;
    const m = this.mapper.forFacet(facet);
    return (
      recs.find((r) => {
        const start = r.fields[hf.start];
        if (!start || new Date(start).getTime() !== startMs) return false;
        const name = r.fields[hf.name];
        if (userId && (!name || name.id !== userId)) return false;
        if (m && m.adventureId) {
          const adv = (r.fields[hf.adventure] || []).map((a) => (a && a.id) || a);
          if (!adv.includes(m.adventureId)) return false;
        }
        return true;
      }) || null
    );
  }

  /** Create the Hours record for a session, or return the one that already exists. */
  async _createOrReuseHours(facet, startMs, extraFields = null) {
    const existing = await this._findExistingHours(startMs, facet);
    if (existing) {
      log.info('engine: Hours already exists for this start —', existing.id, '(not creating a duplicate)');
      return existing;
    }
    const fields = this.mapper.buildHoursFields(facet, startMs);
    if (extraFields) Object.assign(fields, extraFields);
    return this.at.createRecord(this.hoursTable, fields);
  }

  /**
   * Ensure one session is fully and durably written: create it if it doesn't
   * exist in Airtable yet, then close it if an end time has been requested —
   * or, if it was abandoned, leave it open on purpose. Safe to call more than
   * once for the same session (e.g. a stale re-enqueue racing a call that
   * already finished) — `session.closed` guards against doing it twice.
   */
  async _ensureSessionWritten(session) {
    if (session.closed || this._stopped) return;

    if (session.airtableRecordId == null) {
      const { ok, result } = await this._retryUntilDone(
        () => this._createOrReuseHours(session.facet, session.startMs),
        'create Hours record'
      );
      if (!ok) return; // non-retryable/stopped; stays pending, retried on reconnect/relaunch
      session.airtableRecordId = result.id;
      session.payPeriodRange = (result.fields && result.fields[this.cfg.airtable.fields.hours.payPeriodRange]) || null;
      this.store.upsertSession(this._sessionSnapshot(session));
      if (session.abandoned) {
        this.store.setNeedsEndRecordId(session.startMs, session.facet, session.airtableRecordId);
      }
      log.info('engine: opened Hours', result.id, 'face', session.facet);
      this._linkInBackground(session);
      this._emit();
    }

    if (session.closed) return;

    if (session.abandoned) {
      // Created, End deliberately left blank. Nothing more to write; the
      // session is resolved as far as the app is concerned.
      session.closed = true;
      this.store.removeSession(session);
      this._emit();
      return;
    }

    if (session.pendingEndMs == null) return;

    const endMs = session.pendingEndMs;
    const { ok } = await this._retryUntilDone(
      () => this.at.updateRecord(this.hoursTable, session.airtableRecordId, this.mapper.endFields(endMs)),
      'close Hours record'
    );
    if (!ok) return;
    session.closed = true;
    const durationSec = (endMs - session.startMs) / 1000;
    log.info('engine: closed Hours', session.airtableRecordId, 'duration', durationSec.toFixed(0), 's');

    try {
      const head = await this.device.getLastEventNumber(this.histOpts);
      if (head >= 0) this.store.setLastEventNumber(head);
      this.store.setMarkAdvancePending(false);
    } catch (e) {
      log.warn('engine: could not read head event after close', e.message);
      // leave markAdvancePending true; resolved on the next connect
    }

    this.store.removeSession(session);
    this._emit();
  }

  /**
   * Attach an Hours entry to its Pay Period and Adventure Timesheet, off the
   * critical path: a slow or failing lookup must never delay writing an End or
   * lose time. If it can't be done now, the base's own automations still link
   * the entry once it has an End.
   */
  _linkInBackground(session) {
    if (!this.timesheets || session.linked) return;
    this._linkChain = this._linkChain.then(async () => {
      const linked = await this._linkHours({
        recordId: session.airtableRecordId,
        facet: session.facet,
        range: session.payPeriodRange,
      });
      if (linked) session.linked = true;
    });
  }

  async _linkHours({ recordId, facet, range }) {
    if (!this.timesheets || this._stopped || !recordId || !range) return false;
    const hf = this.cfg.airtable.fields.hours;
    const m = this.mapper.forFacet(facet);
    try {
      const r = await this.timesheets.resolve({
        rangeText: range,
        roleId: m && m.billableRoleId,
        adventureId: m && m.adventureId,
        userId: this.mapper.hoursUserId,
      });
      if (!r) {
        log.info('engine: no pay period/timesheet resolved for', recordId, '— leaving it to the base automations');
        return false;
      }
      await this.at.updateRecord(this.hoursTable, recordId, {
        [hf.payPeriod]: [r.payPeriodId],
        [hf.timesheet]: [r.timesheetId],
      });
      log.info('engine: linked', recordId, 'to timesheet', r.timesheetId, r.created ? '(created)' : '');
      return true;
    } catch (e) {
      log.warn('engine: could not link timesheet (the base automation will pick it up):', e.message);
      return false;
    }
  }

  /** Re-attempt writes that previously gave up as non-retryable ("blocked"),
   * triggered on reconnect and on the reconcile interval. A real fix (rotated
   * token, restored table) needs a trigger like this since nothing else would
   * ever retry it. */
  _retryBlockedWrites() {
    if (this.writeStatus !== 'blocked') return;
    const live = this.current && this.current.session;
    for (const open of this.store.sessions) {
      const session =
        live && live.facet === open.facet && live.startMs === open.startMs
          ? live
          : this._sessionFromStore(open);
      log.info('engine: retrying a previously blocked write');
      this._enqueueWrite(() => this._ensureSessionWritten(session));
    }
  }

  // ---- recovery + reconcile ----

  /**
   * First connect after a launch: pick up whatever the previous run left
   * unfinished. Sessions with a recorded end (or an abandon decision) just
   * resume their write. The one session that was still being tracked live
   * when the app stopped needs a decision (see _recoverLiveSession).
   */
  async _recoverOpenSession() {
    const stored = [...this.store.sessions].sort((a, b) => a.startMs - b.startMs);
    if (!stored.length) return;

    const live = [];
    for (const open of stored) {
      const session = this._sessionFromStore(open);
      if (session.abandoned || session.pendingEndMs != null) {
        // A close was requested (or the End was deliberately withheld) before
        // the app stopped, but the write never finished. Force the mark-skip
        // safety net for this startup — a prior run's own reconnect could have
        // cleared it while this write was still retrying.
        this.store.setMarkAdvancePending(true);
        log.info('engine: resuming an unfinished write from a previous run');
        this._enqueueWrite(() => this._ensureSessionWritten(session));
      } else {
        live.push(session);
      }
    }
    // Only the most recent session can legitimately have been live.
    for (const stale of live.slice(0, -1)) this._abandonSession(stale, 'the app was restarted');
    if (live.length) await this._recoverLiveSession(live[live.length - 1]);
  }

  /**
   * A session was still being tracked when the app stopped. Only carry on with
   * it if we can vouch for the time that passed: the gap was short AND the die
   * confirms nothing changed. If the die's own history shows how it ended, use
   * that (the die witnessed it). Otherwise we don't know — leave the End blank.
   */
  async _recoverLiveSession(session) {
    const gapMs = this.store.lastAliveMs ? Date.now() - this.store.lastAliveMs : Infinity;
    let head = -1;
    try {
      head = await this.device.getLastEventNumber(this.histOpts);
    } catch (e) {
      log.warn('engine: could not read the die while recovering', e.message);
    }
    const dieUnchanged = head >= 0 && head <= this.store.lastEventNumber && !this.store.markAdvancePending;

    if (session.facet === this.deviceFacet && dieUnchanged && gapMs <= this._resumeMaxGapMs) {
      // A quick relaunch with the die untouched: carry on with the same entry.
      this.current = { facet: session.facet, startMs: session.startMs, tracked: true, createTimer: null, session };
      log.info(
        'engine: resumed open session',
        session.airtableRecordId || '(pending create)',
        'face',
        session.facet
      );
      if (session.airtableRecordId == null) {
        // The create from before the restart never confirmed — finish it now.
        this._enqueueWrite(() => this._ensureSessionWritten(session));
      }
      return;
    }

    // We can't vouch for the interval. Did the die witness how it ended?
    let recs = [];
    try {
      recs = await this.device.readHistory(this.store.lastEventNumber + 1, this.histOpts);
    } catch (e) {
      log.warn('engine: could not read the die history while recovering', e.message);
    }
    const match = recs.find(
      (r) => r.facet === session.facet && Math.abs(r.startMs - session.startMs) < HISTORY_MATCH_MS
    );
    if (match) {
      session.pendingEndMs = match.endMs;
      this.store.setMarkAdvancePending(true);
      this.store.upsertSession(this._sessionSnapshot(session));
      this._enqueueWrite(() => this._ensureSessionWritten(session));
      log.info('engine: finalizing recovered session from the die history', session.airtableRecordId || '(pending create)');
      return;
    }

    const why = Number.isFinite(gapMs)
      ? `the app was closed for ${Math.max(1, Math.round(gapMs / 60000))} min`
      : 'the app was restarted';
    this._abandonSession(session, why);
  }

  /**
   * Skip the history high-water mark forward to the device's latest event and
   * clear the "mark behind a written record" flag. Used on reconnect and at
   * startup after an unclean prior run, so reconcile can never re-import a
   * session that was already written live (which produced duplicate Hours).
   */
  async _advanceMarkToHead() {
    try {
      const head = await this.device.getLastEventNumber(this.histOpts);
      if (head >= 0) this.store.setLastEventNumber(head);
      this.store.setMarkAdvancePending(false);
    } catch (e) {
      // Leave the pending flag set so the next startup retries the skip.
      log.warn('engine: could not advance history mark to head', e.message);
    }
  }

  async _reconcile() {
    // While paused, never backfill — otherwise the paused interval would be
    // re-imported from the die's onboard history, defeating the pause.
    if (this.paused) return;
    if (this._reconciling) return;
    this._reconciling = true;
    try {
      const head = await this.device.getLastEventNumber(this.histOpts);
      if (head < 0 || head <= this.store.lastEventNumber) {
        log.debug('engine: reconcile - nothing new (head', head, ')');
        return;
      }
      const start = this.store.lastEventNumber + 1;
      const recs = await this.device.readHistory(start, this.histOpts);
      let imported = 0;
      const hf = this.cfg.airtable.fields.hours;
      for (const r of recs) {
        // Live owns sessions that completed at/after we started tracking.
        if (r.endMs >= this.trackingSince) continue;
        if (r.paused) continue;
        if (r.durationSeconds < this.cfg.tracking.minSessionSeconds) continue;
        if (!this.mapper.isTrackable(r.facet)) continue;

        // The die itself recorded this End, so it's safe to write.
        const rec = await this._createOrReuseHours(r.facet, r.startMs, this.mapper.endFields(r.endMs));
        imported++;
        // Advance past this event as soon as it's written, so a later failure
        // in this same loop can't re-import already-written sessions (duplicate
        // Hours entries) on the next reconcile.
        this.store.setLastEventNumber(r.eventNumber);
        const range = rec.fields && rec.fields[hf.payPeriodRange];
        this._linkChain = this._linkChain.then(() =>
          this._linkHours({ recordId: rec.id, facet: r.facet, range })
        );
      }
      this.store.setLastEventNumber(head);
      if (imported) log.info('engine: reconcile backfilled', imported, 'sessions');
    } catch (e) {
      log.error('engine: reconcile failed', e.message);
    } finally {
      this._reconciling = false;
      this._emit();
    }
  }

  _scheduleReconcile() {
    clearInterval(this._reconcileTimer);
    const ms = this.cfg.tracking.reconcileIntervalMinutes * 60 * 1000;
    this._reconcileTimer = setInterval(() => {
      if (this.connected) {
        this._reconcile().catch((e) => log.error('engine: reconcile', e.message));
        this._retryBlockedWrites();
      }
    }, ms);
  }

  // ---- manual pause / resume ----

  /**
   * Suspend tracking from the UI. Closes the open Hours record at "now" so time
   * stops accruing, then ignores facet flips and skips reconcile until resumed.
   * The paused interval is billed to no one.
   */
  async pause() {
    if (this.paused) return this.snapshot();
    log.info('engine: tracking paused by user');
    await this._closeCurrent(Date.now());
    this.paused = true;
    this._emit();
    return this.snapshot();
  }

  /**
   * Resume tracking. Advances the history high-water mark to the device's
   * current head so nothing recorded during the pause is backfilled, then
   * starts a fresh session for whatever face is up.
   */
  async resume() {
    if (!this.paused) return this.snapshot();
    log.info('engine: tracking resumed by user');
    this.paused = false;
    // Discard onboard events from the paused window: mark them handled so the
    // next reconcile skips straight past them.
    if (this.connected) {
      try {
        const head = await this.device.getLastEventNumber(this.histOpts);
        if (head >= 0) this.store.setLastEventNumber(head);
      } catch (e) {
        log.warn('engine: resume could not advance history mark', e.message);
      }
      if (this.deviceFacet > 0) await this._beginSession(this.deviceFacet, Date.now());
    }
    this._emit();
    return this.snapshot();
  }

  // ---- live re-read of the Airtable face setup ----

  /**
   * Re-read the TimeFlip record, faces and Adventure names from Airtable —
   * someone may have changed a face's Adventure, Billable Role, Hour Type or
   * Status while we're running.
   *
   * If the config for the face that's currently up changed materially, the open
   * Hours entry is closed at "now" and a new one started under the new mapping,
   * so time before and after the edit is billed correctly. A face that just
   * became trackable starts tracking; one that no longer is gets closed out.
   */
  async refreshMapping() {
    const facet = this.deviceFacet || (this.current ? this.current.facet : 0);
    const before = facet ? this._mappingSignature(facet) : null;

    await this.mapper.load();

    const after = facet ? this._mappingSignature(facet) : null;
    if (facet > 0 && before !== after) {
      log.info('engine: face', facet, 'config changed on resync — restarting session');
      await this._closeCurrent(Date.now());
      await this._beginSession(facet, Date.now());
    }
    this._emit();
    return this.snapshot();
  }

  /** Compact fingerprint of a face's config, to detect meaningful changes. */
  _mappingSignature(facet) {
    const m = this.mapper.forFacet(facet);
    const trackable = this.mapper.isTrackable(facet);
    if (!m) return `unmapped:${trackable}`;
    return [trackable, m.adventureId, m.billableRoleId, m.hourType, m.status].join('|');
  }

  // ---- UI snapshot ----

  snapshot(extra = {}) {
    const c = this.current;
    const map = c ? this.mapper.forFacet(c.facet) : null;
    return {
      connected: this.connected,
      paused: this.paused,
      deviceFacet: this.deviceFacet,
      currentFacet: c ? c.facet : 0,
      tracking: !!(c && c.tracked),
      // Why the face that's up isn't being tracked (null when it is).
      notTrackingReason: c && !c.tracked ? this.mapper.trackableReason(c.facet) : null,
      openRecordId: c && c.session ? c.session.airtableRecordId : null,
      sessionStartMs: c ? c.startMs : null,
      adventureId: map ? map.adventureId : null,
      adventureName: map ? map.adventureName : null,
      billableRoleName: map ? map.billableRoleName : null,
      deliverableName: map ? map.deliverableName : null,
      hourType: map ? map.hourType : null,
      lastEventNumber: this.store.lastEventNumber,
      // When the face/adventure/deliverable data was last loaded from Airtable.
      lastSyncedMs: this.mapper.lastLoadedMs || null,
      assigneeUserId: this.mapper.assigneeUserId,
      // Set when the picked device belongs to someone else (time still logs as you).
      ownerWarning: this.mapper.ownerWarning(),
      faceCount: this.mapper.faceMap.size,
      hoursTable: this.hoursTable,
      // Writing to the practice table — this time never reaches payroll.
      isTestingTarget: this.hoursTable === TABLES.hoursTesting,
      // 'ok' | 'retrying' | 'blocked' — a save to Airtable that hasn't landed yet.
      writeStatus: this.writeStatus,
      writeStatusSince: this.writeStatusSince,
      // Entries left without an End because the app lost track — the person
      // needs to set those themselves.
      needsEnd: this.store.needsEnd,
      ...extra,
    };
  }

  _emit(extra = {}) {
    this.emit('update', this.snapshot(extra));
  }

  async stop() {
    this._stopped = true;
    clearInterval(this._reconcileTimer);
    clearInterval(this._heartbeatTimer);
    this._cancelPendingCreate();
    // Record when we stopped, so the next launch can tell a quick relaunch from
    // a long absence. The open record is left as-is; the next launch decides
    // whether it can vouch for it (see _recoverLiveSession).
    this.store.setLastAlive(Date.now());
  }
}

module.exports = { SyncEngine };
