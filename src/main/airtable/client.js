'use strict';

const log = require('../util/logger');

const API_ROOT = 'https://api.airtable.com/v0';
const REQUEST_TIMEOUT_MS = 20000;
// Backoff schedule for retryable failures (network errors, timeouts, 429, 5xx).
// ~31s of automatic retry absorbs the large majority of transient wifi blips
// before the caller ever sees a failure.
const RETRY_DELAYS_MS = [1000, 2000, 4000, 8000, 16000];

/** True for errors worth retrying automatically: network blips, timeouts, rate
 * limits, and server-side failures. False for anything that looks like a real
 * misconfiguration (bad token, missing record, bad field) that retrying won't fix. */
function isRetryable(err) {
  if (err.name === 'AbortError') return true; // our own timeout
  if (typeof err.status === 'number') return err.status === 429 || err.status >= 500;
  return true; // fetch threw (DNS/connection failure) — assume transient
}

/**
 * Minimal Airtable REST client over the built-in fetch (Electron main / Node 18+).
 * Handles auth, JSON, request timeouts, and retries transient failures
 * (network errors, timeouts, 429, 5xx) with exponential backoff. Errors thrown
 * to the caller carry `.retryable` so a caller with its own longer-lived retry
 * loop (SyncEngine) can decide whether to keep trying or stop and surface it.
 */
class AirtableClient {
  constructor({ token, baseId }) {
    if (!token || !baseId) throw new Error('AirtableClient requires token and baseId');
    this.token = token;
    this.baseId = baseId;
  }

  async _request(method, urlPath, body, attempt = 0) {
    const url = `${API_ROOT}/${this.baseId}/${urlPath}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    let res;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.token}`,
          'Content-Type': 'application/json',
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
    } catch (err) {
      return this._retryOrThrow(err, method, urlPath, body, attempt);
    } finally {
      clearTimeout(timeout);
    }

    if ((res.status === 429 || res.status >= 500) && attempt < RETRY_DELAYS_MS.length) {
      const err = Object.assign(new Error(`Airtable ${method} ${urlPath} -> ${res.status}`), {
        status: res.status,
      });
      return this._retryOrThrow(err, method, urlPath, body, attempt);
    }

    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Airtable ${method} ${urlPath} -> ${res.status}: ${text}`);
      err.status = res.status;
      err.retryable = false; // reached max retries above, or a non-retryable 4xx
      throw err;
    }
    return text ? JSON.parse(text) : {};
  }

  /** Retry a failed attempt (network error or 429/5xx) with backoff, or give up. */
  async _retryOrThrow(err, method, urlPath, body, attempt) {
    const retryable = isRetryable(err);
    if (retryable && attempt < RETRY_DELAYS_MS.length) {
      const delay = RETRY_DELAYS_MS[attempt];
      log.warn(
        `airtable: ${method} ${urlPath} failed (${err.message}), retrying in ${delay}ms`,
        `(attempt ${attempt + 1}/${RETRY_DELAYS_MS.length})`
      );
      await new Promise((r) => setTimeout(r, delay));
      return this._request(method, urlPath, body, attempt + 1);
    }
    err.retryable = retryable;
    if (err.name === 'AbortError') err.message = `Airtable ${method} ${urlPath} timed out`;
    throw err;
  }

  /**
   * Who does this token belong to? Returns { id, email?, scopes }.
   * Not base-scoped, so it can't go through _request(). `id` (usr…) is always
   * present; `email` only if the token has the user.email:read scope.
   */
  async whoami() {
    const res = await fetch(`${API_ROOT}/meta/whoami`, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Airtable whoami -> ${res.status}: ${text}`);
    return text ? JSON.parse(text) : {};
  }

  /**
   * List records, following Airtable's pagination so ALL matching records come
   * back (Airtable caps each page at 100). `maxRecords` caps the total.
   */
  async listRecords(tableId, { filterByFormula, fields, maxRecords, view } = {}) {
    const all = [];
    let offset;
    do {
      const params = new URLSearchParams();
      // Fields keyed by id so callers index by stable ids, not names.
      params.set('returnFieldsByFieldId', 'true');
      if (view) params.set('view', view); // return only records visible in this view
      if (filterByFormula) params.set('filterByFormula', filterByFormula);
      if (Array.isArray(fields)) fields.forEach((f) => params.append('fields[]', f));
      if (offset) params.set('offset', offset);
      const data = await this._request('GET', `${tableId}?${params.toString()}`);
      all.push(...(data.records || []));
      offset = data.offset;
      if (maxRecords && all.length >= maxRecords) return all.slice(0, maxRecords);
    } while (offset);
    return all;
  }

  async getRecord(tableId, recordId) {
    return this._request(
      'GET',
      `${tableId}/${encodeURIComponent(recordId)}?returnFieldsByFieldId=true`
    );
  }

  // Responses are keyed by field id (like reads), so callers can pick computed
  // fields — e.g. a formula result — out of the response by stable id.
  async createRecord(tableId, fields, { typecast = true } = {}) {
    const data = await this._request('POST', tableId, {
      fields,
      typecast,
      returnFieldsByFieldId: true,
    });
    log.debug('airtable: created', tableId, data.id);
    return data;
  }

  async updateRecord(tableId, recordId, fields, { typecast = true } = {}) {
    const data = await this._request(
      'PATCH',
      `${tableId}/${encodeURIComponent(recordId)}`,
      { fields, typecast, returnFieldsByFieldId: true }
    );
    log.debug('airtable: updated', tableId, recordId);
    return data;
  }
}

module.exports = { AirtableClient };
