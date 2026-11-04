'use strict';

/**
 * Baked-in mapping for the WxW Delivery base. These IDs are stable and are NOT
 * something an end user should ever have to see or type — the setup screen only
 * asks for an Airtable token and which TimeFlip record is theirs. Everything
 * else is assembled from here.
 */

const BASE_ID = 'appOa0ZMtkRoHMSW3';

const TABLES = {
  timeflip: 'tblJR92EMiEcdKcpN',
  faces: 'tblVakgKaD6vfNj8l',
  adventures: 'tblCSJIhA8QpXVfsl',
  billableRoles: 'tblDkZbJpIQiphlF8',
  deliverables: 'tblDD6wLbGyQtZ4AZ',
  people: 'tblDM0kyR5FtWtu1W',
  hoursTesting: 'tbll6GJlXkJyjhPom',
  hoursProduction: 'tblOtz0vowbHJnuAG',
  // The payroll chain behind Hours: Pay Periods -> Adventure Timesheets -> payroll.
  payPeriods: 'tblAtkhiYTRFtPJr5',
  timesheets: 'tblyneDc4145rpkd2',
};

const FIELDS = {
  timeflip: {
    currentFace: 'fldwteQGbq6dpvWVi',
    faces: 'fldo9LOadiUJYhdaA',
    airtableUserFromAssignee: 'fldbkpJV5rBUcEVyj',
  },
  people: {
    // Used only to build the "select your name" list. We read only the display
    // name and the linked Airtable User (whose id time is logged under) — the
    // sensitive PII fields are never fetched.
    name: 'fld6iNYarSDxlaN83',
    airtableUser: 'fldNsvKz30pzeUtds',
  },
  faces: {
    faceNumber: 'fldfI8hgi4cLeVh1e',
    adventures: 'fldOijNaTKvKnbpS1',
    deliverable: 'fld4iNVh8BW4jCWK3',
    billableRole: 'fld6ZQVSWeLR8vght',
    hourType: 'fldnXNSvcDUKepKjA',
    timeflipLink: 'fldzgh2sV2Yb6eQ33',
    status: 'fldd1XT4ShFX3Q6SF',
  },
  adventures: {
    // Resolve the display name for a face's linked Adventure. Prefer the plain
    // "Project Name"; fall back to the "Project" primary formula (id + name).
    projectName: 'fldqG21IJZ9BXDIVw',
    project: 'fldpeovVxIjgfrxJq',
    // Inverse of Adventure Timesheet.Adventure — every timesheet on this Adventure.
    timesheets: 'fldybjeLcuxdNhjoZ',
  },
  billableRoles: {
    // Prefer the bare role ("Senior Manager"); fall back to the primary formula
    // ("Kyle Dingman | Senior Manager"). The same person can have several roles
    // on one Adventure, so this is what tells two such faces apart.
    role: 'fldfQTrMQlm8rc0QR',
    name: 'fldx1S3OVDB2Uq8P3',
    // Inverse of Adventure Timesheet.Billable Role — every timesheet for this role.
    timesheets: 'fld8te7boCEO0GBP5',
  },
  payPeriods: {
    // "11/1/2026-11/15/2026" — the same text Hours' Pay Period Range Check yields.
    range: 'fldhmYaHfGBezIDAX',
    // Inverse of Adventure Timesheet.Pay Period — every timesheet in this period.
    timesheets: 'fldvBsOKr2NsGgGhf',
  },
  timesheets: {
    billableRole: 'fldmsszq5dTio5z5m',
    adventure: 'fldoELHLzvtEydXL6',
    payPeriod: 'fldicJvsdDTfR9di0',
    hours: 'fldWoihKkd9xoYK2y',
    name: 'fldqj3nwM7ed9Utuq',
    // A timesheet the base's own de-dupe automation has retired — never link to one.
    duplicate: 'fld1OZHAep7YsVypI',
    // Auto-number; the de-dupe automation keeps the lowest.
    id: 'fld0wGtU0Fz8bnWvi',
  },
  deliverables: {
    // Prefer the clean "Name" ("TRMC Whitepaper"); fall back to the "Title"
    // primary formula, which carries id prefixes and status suffixes.
    name: 'flddjEH2JYdk1FXpT',
    title: 'fldIacQZFV3pWkmb4',
  },
  // The two Hours tables have different field IDs; the active set is chosen by
  // the "use production" toggle.
  hoursTesting: {
    name: 'fldcn8Q3TOc63sYcS',
    billableRole: 'fldEpwHqXxMTVsSj0',
    adventure: 'fld5MuswbMcdFTZd7',
    start: 'fldIOHHxPcKAunfEJ',
    end: 'fldL4XntzyJGMUcrX',
    type: 'fldD3jhBMxIZbeoGF',
  },
  hoursProduction: {
    name: 'fldFK17dk0EftyDoc',
    billableRole: 'fld7MpYAoJe2lyxvk',
    adventure: 'fldy9nJGCYEm5ZEpr',
    start: 'fldbbAYHgocJUtUQ3',
    end: 'flderQED0KbPc0RDh',
    type: 'fld6qcyLdJa8Bk3SZ',
    // Only production Hours has these (Hours Testing has no Deliverable link, and
    // its Pay Period / Timesheet links point into the real payroll tables, which
    // Development mode must never touch).
    deliverable: 'fldq8lqNp1rg9esL8',
    payPeriod: 'fldzhr7xWbUrZEcpN',
    timesheet: 'fldtXlfOLU4UPUaK2',
    // Formula: the pay-period range text Airtable derives from Start. Reading it
    // back after create keeps the app's pay-period choice identical to the
    // base's own "Start date populated Pay Period" automation, boundaries included.
    payPeriodRange: 'fldM94ROBizwIcE7o',
  },
};

// The "select your name" list is driven by the People table's "Active WxW Team"
// view — it already encodes the active-staff filter, so the app just reads that
// view instead of fetching and filtering the whole table.
const PEOPLE_ACTIVE_VIEW = 'viwciJPTd1rSqKhRQ';

const TRACKING_DEFAULTS = {
  pauseFaces: [],
  minSessionSeconds: 30,
  reconcileIntervalMinutes: 15,
  historyDurationLittleEndian: true,
};

module.exports = { BASE_ID, TABLES, FIELDS, PEOPLE_ACTIVE_VIEW, TRACKING_DEFAULTS };
