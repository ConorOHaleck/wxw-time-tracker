'use strict';

const log = require('../util/logger');

const REC_ID = /^rec[A-Za-z0-9]{14}$/;
const PAY_PERIOD_TTL_MS = 10 * 60 * 1000;
const PAY_PERIOD_REFRESH_ON_MISS_MS = 60 * 1000;

/**
 * Finds (or creates) the Adventure Timesheet an Hours entry belongs to, using
 * the same key the base's own "Schedule Time - ... create Adventure Timesheet"
 * automation uses: Billable Role + Adventure + Pay Period, ignoring timesheets
 * marked Duplicate. Doing it at write time means an entry is attached to its
 * timesheet immediately — the daily automation only picks up entries that
 * already have an End, and not until 4:30pm Pacific.
 *
 * Lookups never use formulas on linked-record text. Instead they intersect the
 * inverse link lists (Pay Period -> its timesheets, Billable Role -> its
 * timesheets, Adventure -> its timesheets), which come back as stable record ids.
 */
class TimesheetLinker {
  constructor(airtable, cfg) {
    this.at = airtable;
    this.tables = cfg.airtable.tables;
    this.f = cfg.airtable.fields;
    this._payPeriods = null; // Map: "11/1/2026-11/15/2026" -> record id
    this._payPeriodsLoadedAt = 0;
  }

  async _loadPayPeriods() {
    const pf = this.f.payPeriods;
    const recs = await this.at.listRecords(this.tables.payPeriods, { fields: [pf.range] });
    this._payPeriods = new Map();
    for (const r of recs) {
      const range = r.fields[pf.range];
      if (range) this._payPeriods.set(range, r.id);
    }
    this._payPeriodsLoadedAt = Date.now();
  }

  /** The Pay Period record for a range text like "11/1/2026-11/15/2026", or null. */
  async payPeriodId(range) {
    if (!range) return null;
    const stale = !this._payPeriods || Date.now() - this._payPeriodsLoadedAt > PAY_PERIOD_TTL_MS;
    if (stale) await this._loadPayPeriods();
    let id = this._payPeriods.get(range);
    if (!id && Date.now() - this._payPeriodsLoadedAt > PAY_PERIOD_REFRESH_ON_MISS_MS) {
      // A new period may have been added since we last looked.
      await this._loadPayPeriods();
      id = this._payPeriods.get(range);
    }
    return id || null;
  }

  /** The record ids in a link field of one record, e.g. a Pay Period's timesheets. */
  async _linkedIds(tableId, recordId, fieldId) {
    if (!REC_ID.test(recordId)) return [];
    const recs = await this.at.listRecords(tableId, {
      filterByFormula: `RECORD_ID()='${recordId}'`,
      fields: [fieldId],
    });
    return (recs[0] && recs[0].fields[fieldId]) || [];
  }

  /** The live (non-Duplicate) timesheet for this role + adventure + period, or null. */
  async findTimesheet({ payPeriodId, roleId, adventureId }) {
    const [inPeriod, forRole, forAdventure] = await Promise.all([
      this._linkedIds(this.tables.payPeriods, payPeriodId, this.f.payPeriods.timesheets),
      this._linkedIds(this.tables.billableRoles, roleId, this.f.billableRoles.timesheets),
      this._linkedIds(this.tables.adventures, adventureId, this.f.adventures.timesheets),
    ]);
    const role = new Set(forRole);
    const adventure = new Set(forAdventure);
    const candidates = inPeriod.filter((id) => role.has(id) && adventure.has(id) && REC_ID.test(id));
    if (!candidates.length) return null;

    const tf = this.f.timesheets;
    const recs = await this.at.listRecords(this.tables.timesheets, {
      filterByFormula: `OR(${candidates.map((id) => `RECORD_ID()='${id}'`).join(',')})`,
      fields: [tf.duplicate, tf.id],
    });
    const live = recs.filter((r) => !r.fields[tf.duplicate]);
    if (!live.length) return null;
    // Same keeper rule as the base's de-dupe automation: the lowest I.D. wins.
    live.sort((a, b) => (a.fields[tf.id] || 0) - (b.fields[tf.id] || 0));
    return live[0].id;
  }

  /**
   * Work out the Pay Period + Adventure Timesheet for an Hours entry, creating
   * the timesheet if it doesn't exist yet. Returns null when it can't be
   * resolved (unknown pay period, role or adventure) — the base's automations
   * remain the backstop in that case.
   */
  async resolve({ rangeText, roleId, adventureId, userId }) {
    if (!roleId || !adventureId) return null;
    const payPeriodId = await this.payPeriodId(rangeText);
    if (!payPeriodId) return null;

    const key = { payPeriodId, roleId, adventureId };
    let timesheetId = await this.findTimesheet(key);
    let created = false;

    if (!timesheetId) {
      const tf = this.f.timesheets;
      const fields = {
        [tf.billableRole]: [roleId],
        [tf.adventure]: [adventureId],
        [tf.payPeriod]: [payPeriodId],
      };
      if (userId) fields[tf.name] = { id: userId };
      const rec = await this.at.createRecord(this.tables.timesheets, fields);
      created = true;
      timesheetId = rec.id;

      // If the daily automation (or another install) created one at the same
      // moment, converge on the lowest I.D. and retire ours as a Duplicate for
      // the base's own cleanup to delete.
      const winner = await this.findTimesheet(key);
      if (winner && winner !== rec.id) {
        await this.at
          .updateRecord(this.tables.timesheets, rec.id, { [tf.duplicate]: true })
          .catch((e) => log.warn('timesheets: could not mark duplicate', e.message));
        timesheetId = winner;
        created = false;
      }
    }
    return { payPeriodId, timesheetId, created };
  }
}

module.exports = { TimesheetLinker };
