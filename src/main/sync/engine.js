'use strict';

const EventEmitter = require('events');
const log = require('../util/logger');
const { TABLES } = require('../defaults');

// Backoff schedule for a durable write that Layer 1 (AirtableClient's own
// ~31s of retries) couldn't get through — e.g. a sustained outage, not a
// blip. Doubles from 3s up to a 5-minute ceiling, same shape as the BLE
// reconnect backoff in src/renderer/ble.js, and keeps retrying indefinitely
// for retryable errors: this is payroll data, so we never just give up on a
// transient failure.
const WRITE_RETRY_MIN_MS = 3000;
const WRITE_RETRY_MAX_MS = 5 * 60 * 1000;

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
 * A third concern threads through both: DURABILITY. Once a session is real
 * (past minSessionSeconds), its intent — start it, later end it at some time —
 * is persisted to the local store *before* the corresponding Airtable call is
 * attempted, and the history mark only ever advances *after* a write is
 * confirmed. A transient failure (wifi blip, brief outage) retries with
 * backoff instead of silently discarding the session; a crash or forced quit
 * mid-write resumes the same write on the next launch instead of losing it.
 * See _ensureSessionWritten() and _recoverOpenSession().
 *
 * Emits 'update' with a snapshot for the UI.
 */
class SyncEngine extends EventEmitter {
  constructor({ device, mapper, store, airtable, cfg }) {
    super();
    this.device = device;
    this.mapper = mapper;
    this.store = store;
    this.at = airtable;
    this.cfg = cfg;
    this.hoursTable = cfg.airtable.tables.hoursTarget;
    this.histOpts = { durationLittleEndian: cfg.tracking.historyDurationLittleEndian };
    // Overridable so tests aren't stuck waiting on real multi-minute backoff.
    this._writeRetryMinMs = cfg.tracking.writeRetryMinMs ?? WRITE_RETRY_MIN_MS;
    this._writeRetryMaxMs = cfg.tracking.writeRetryMaxMs ?? WRITE_RETRY_MAX_MS;

    this.trackingSince = 0;
    this.current = null; // { facet, startMs, tracked, createTimer, session }
    this.deviceFacet = 0;
    this.connected = false;
    this._reconcileTimer = null;
    this._reconciling = false;
    // Cleared once we've connected this run. Distinguishes the first connect
    // (recover + backfill legitimate past time) from a later reconnect after a
    // BLE drop (Option B: the gap was closed at disconnect, don't re-bill it).
    this._everReady = false;
    // Manual pause from the UI. While paused, live tracking is suspended AND
    // reconcile is skipped, so the paused interval is never billed — not live,
    // and not backfilled from the die's onboard history later. In-memory only:
    // a fresh launch starts tracking normally.
    this.paused = false;

    // Serializes every durable Airtable write (create/close) through a single
    // chain, so overlapping flips can't race each other's create/close calls
    // or advance the history mark out of order. Never awaited by callers —
    // a write that's stuck retrying must not block live tracking of the next
    // session, so this always resolves quickly; the actual write happens in
    // the background.
    this._writeChain = Promise.resolve();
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
  }

  // ---- device lifecycle ----

  async _onReady() {
    this.connected = true;
    this.trackingSince = Date.now();
    this.deviceFacet = this.device.lastFacet;

    if (this._everReady) {
      // Reconnect after a BLE drop. Under Option B the session that was open
      // when the link dropped was already closed at the disconnect time, and
      // the disconnected gap is not billed. Mark everything the die recorded
      // during the gap as handled so reconcile can't back-bill it, then start
      // fresh below.
      await this._advanceMarkToHead();
    } else {
      this._everReady = true;
      // First connect this run: recover a session left open when the app last
      // closed.
      await this._recoverOpenSession();
      if (this.store.markAdvancePending) {
        // The previous run wrote (or was in the middle of writing) a session
        // it couldn't durably confirm the mark for. Skip past it rather than
        // re-derive exactly what's handled — the same safety net a disconnect
        // close uses. Any still-unconfirmed write keeps retrying in the
        // background regardless (see _recoverOpenSession).
        log.info('engine: prior run left unmarked live sessions — advancing mark, skipping backfill');
        await this._advanceMarkToHead();
      } else {
        // Backfill anything the die recorded while the app was cleanly closed.
        await this._reconcile();
      }
    }

    // Begin the current live session if the device is sitting on a trackable
    // face — unless the user has tracking paused.
    if (this.deviceFacet > 0 && !this.paused) {
      await this._beginSession(this.deviceFacet, Date.now());
    }

    this._scheduleReconcile();
    this._retryBlockedWrites();
    this._emit();
  }

  _onStatus(state) {
    this.connected = state === 'ready';
    if (state === 'disconnected' || state === 'idle') {
      // Option B: don't bill the disconnected gap. Close the open session at the
      // moment the link dropped; a fresh session starts on reconnect. The
      // history mark is left alone here (GATT is down) — the reconnect advances
      // it past the gap so reconcile can't duplicate this closed record.
      if (!this.paused) {
        this._closeCurrent(Date.now(), { skipHistoryMark: true }).catch((e) =>
          log.error('engine: close on disconnect', e.message)
        );
      } else {
        this._cancelPendingCreate();
      }
    }
    this._emit({ bleState: state });
  }

  // ---- live tracking ----

  async _onFacet(facet) {
    this.deviceFacet = facet;
    log.info('engine: facet ->', facet);
    // Paused: reflect the face for display, but never open or close a session.
    if (this.paused) {
      this._emit();
      return;
    }
    await this._closeCurrent(Date.now());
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

  async _beginSession(facet, startMs) {
    if (!this.mapper.isTrackable(facet)) {
      this.current = { facet, startMs, tracked: false, session: null, createTimer: null };
      log.info('engine: facet', facet, 'is not trackable (pause/idle/unmapped)');
      return;
    }
    // Defer creation until the session outlives minSessionSeconds (ignore
    // nudges). The session object exists from the moment of the flip, but
    // nothing is persisted or written until the timer fires — a sub-threshold
    // nudge is deliberately never tracked, durably or otherwise.
    const session = {
      facet,
      startMs,
      airtableRecordId: null,
      pendingEndMs: null,
      skipHistoryMark: false,
      closed: false,
    };
    this.current = { facet, startMs, tracked: true, session, createTimer: null };
    const delayMs = this.cfg.tracking.minSessionSeconds * 1000;
    this.current.createTimer = setTimeout(() => {
      this.current.createTimer = null;
      // Persisted BEFORE the Airtable call is attempted: a crash or forced
      // quit from this point on resumes the write on next launch instead of
      // losing the session (see _recoverOpenSession).
      this.store.setOpenSession(this._sessionSnapshot(session));
      this._enqueueWrite(() => this._ensureSessionWritten(session));
    }, delayMs);
  }

  async _closeCurrent(endMs, { skipHistoryMark = false } = {}) {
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
    session.skipHistoryMark = skipHistoryMark;
    // Flag the mark as unconfirmed the moment we decide to close, not after
    // the write lands. If the app crashes anywhere before this write is
    // confirmed, the next startup skips reconcile and jumps the mark to head
    // instead of racing to re-derive exactly what's already handled — the
    // same safety net a disconnect close already relied on, now covering
    // every close.
    this.store.setMarkAdvancePending(true);
    this.store.setOpenSession(this._sessionSnapshot(session));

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
    };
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
   * dead token or missing table forever.
   */
  async _retryUntilDone(fn, label) {
    let delay = this._writeRetryMinMs;
    for (;;) {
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
   * Ensure one session is fully and durably written: create it if it doesn't
   * exist in Airtable yet, then close it if an end time has been requested.
   * Safe to call more than once for the same session (e.g. a stale re-enqueue
   * racing a call that already finished) — `session.closed` guards against
   * doing the close twice.
   */
  async _ensureSessionWritten(session) {
    if (session.closed) return;

    if (session.airtableRecordId == null) {
      const { ok, result } = await this._retryUntilDone(
        () => this.at.createRecord(this.hoursTable, this.mapper.buildHoursFields(session.facet, session.startMs)),
        'create Hours record'
      );
      if (!ok) return; // non-retryable; stays pending, retried on reconnect/relaunch
      session.airtableRecordId = result.id;
      this.store.setOpenSession(this._sessionSnapshot(session));
      log.info('engine: opened Hours', result.id, 'face', session.facet);
      this._emit();
    }

    if (session.closed || session.pendingEndMs == null) return;

    const endMs = session.pendingEndMs;
    const { ok } = await this._retryUntilDone(
      () => this.at.updateRecord(this.hoursTable, session.airtableRecordId, this.mapper.endFields(endMs)),
      'close Hours record'
    );
    if (!ok) return;
    session.closed = true;
    const durationSec = (endMs - session.startMs) / 1000;
    log.info('engine: closed Hours', session.airtableRecordId, 'duration', durationSec.toFixed(0), 's');

    if (session.skipHistoryMark) {
      // GATT is down (disconnect close) — can't read the device head right
      // now. markAdvancePending is already true; the next connect/startup
      // resolves it via _advanceMarkToHead().
    } else {
      try {
        const head = await this.device.getLastEventNumber(this.histOpts);
        if (head >= 0) this.store.setLastEventNumber(head);
        this.store.setMarkAdvancePending(false);
      } catch (e) {
        log.warn('engine: could not read head event after close', e.message);
        // leave markAdvancePending true; resolved on the next connect
      }
    }

    // Guard against clobbering a newer session's pointer — this write may be
    // finishing well after the fact (a long retry, or a recovered session).
    if (this.store.openSession && this.store.openSession.airtableRecordId === session.airtableRecordId) {
      this.store.clearOpenSession();
    }
    this._emit();
  }

  /** Re-attempt a write that previously gave up as non-retryable ("blocked"),
   * triggered on reconnect and on the reconcile interval. A real fix (rotated
   * token, restored table) needs a trigger like this since nothing else would
   * ever retry it. */
  _retryBlockedWrites() {
    if (this.writeStatus !== 'blocked') return;
    const open = this.store.openSession;
    if (!open) return;
    const live = this.current && this.current.session;
    const session =
      live && live.facet === open.facet && live.startMs === open.startMs
        ? live
        : {
            facet: open.facet,
            startMs: open.startMs,
            airtableRecordId: open.airtableRecordId ?? null,
            pendingEndMs: open.pendingEndMs ?? null,
            skipHistoryMark: false,
            closed: false,
          };
    log.info('engine: retrying a previously blocked write');
    this._enqueueWrite(() => this._ensureSessionWritten(session));
  }

  // ---- recovery + reconcile ----

  async _recoverOpenSession() {
    const open = this.store.openSession;
    if (!open) return;

    const session = {
      facet: open.facet,
      startMs: open.startMs,
      airtableRecordId: open.airtableRecordId ?? null,
      pendingEndMs: open.pendingEndMs ?? null,
      skipHistoryMark: false,
      closed: false,
    };

    if (session.pendingEndMs == null && open.facet === this.deviceFacet) {
      // Same face still up: resume the existing live session in place.
      this.current = { facet: session.facet, startMs: session.startMs, tracked: true, createTimer: null, session };
      log.info(
        'engine: resumed open session',
        session.airtableRecordId || '(pending create)',
        'face',
        session.facet
      );
      this.deviceFacet = 0; // prevent _onReady from opening a duplicate for this face
      if (session.airtableRecordId == null) {
        // The create from before the restart never confirmed — finish it now.
        this._enqueueWrite(() => this._ensureSessionWritten(session));
      }
      return;
    }

    if (session.pendingEndMs != null) {
      // A close was requested (by this run or a previous one) but never
      // confirmed written. Force the mark-skip safety net for this startup —
      // it may already be set from before, but a prior run's own reconnect
      // could have cleared it while this write was still retrying.
      this.store.setMarkAdvancePending(true);
      log.info('engine: resuming an unconfirmed close from a previous run');
      this._enqueueWrite(() => this._ensureSessionWritten(session));
      return;
    }

    // Face changed while we were off: the session ended onboard. Finalize its
    // record from history if we can find the matching event, else best-effort.
    try {
      const recs = await this.device.readHistory(this.store.lastEventNumber + 1, this.histOpts);
      const match = recs.find(
        (r) => r.facet === open.facet && Math.abs(r.startMs - open.startMs) < 120000
      );
      const endMs = match ? match.endMs : open.startMs;
      session.pendingEndMs = endMs;
      this.store.setMarkAdvancePending(true);
      this.store.setOpenSession(this._sessionSnapshot(session));
      this._enqueueWrite(() => this._ensureSessionWritten(session));
      log.info('engine: finalizing recovered session', session.airtableRecordId || '(pending create)');
    } catch (e) {
      log.warn('engine: could not finalize recovered session', e.message);
    }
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
      for (const r of recs) {
        // Live owns sessions that completed at/after we started tracking.
        if (r.endMs >= this.trackingSince) continue;
        if (r.paused) continue;
        if (r.durationSeconds < this.cfg.tracking.minSessionSeconds) continue;
        if (!this.mapper.isTrackable(r.facet)) continue;

        const fields = this.mapper.buildHoursFields(r.facet, r.startMs);
        Object.assign(fields, this.mapper.endFields(r.endMs));
        await this.at.createRecord(this.hoursTable, fields);
        imported++;
        // Advance past this event as soon as it's written, so a later failure
        // in this same loop can't re-import already-written sessions (duplicate
        // Hours entries) on the next reconcile.
        this.store.setLastEventNumber(r.eventNumber);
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
      ...extra,
    };
  }

  _emit(extra = {}) {
    this.emit('update', this.snapshot(extra));
  }

  async stop() {
    clearInterval(this._reconcileTimer);
    this._cancelPendingCreate();
    // Leave the open record open; it will be finalized on next launch from history.
  }
}

module.exports = { SyncEngine };
