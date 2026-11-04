'use strict';

const $ = (id) => document.getElementById(id);
let snapshot = null;
let pairedName = '';
let devices = [];
// Which occurrence of the write-status warning the user has dismissed —
// keyed by writeStatusSince, so dismissing silences THIS outage but a fresh
// one later (a new writeStatusSince) still shows the banner.
let dismissedWriteStatusSince = null;

function show(view) {
  $('setupView').classList.toggle('hidden', view !== 'setup');
  $('statusView').classList.toggle('hidden', view !== 'status');
  // The header's action slot: Settings on the tracking screen, Save on setup.
  $('settingsBtn').classList.toggle('hidden', view !== 'status');
  $('saveBtn').classList.toggle('hidden', view !== 'setup');
}

// ---------- status view ----------

function fmtTime(ms) {
  if (!ms) return '—';
  return new Date(ms).toLocaleTimeString();
}

/** Show a pill with `value` as its text, or hide it when `value` is falsy. */
function setChip(id, value) {
  const el = $(id);
  if (value) {
    el.textContent = value;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

function render(s) {
  snapshot = s || snapshot;
  if (!snapshot) return;
  const s2 = snapshot;

  $('conn').textContent = s2.connected ? 'Connected' : s2.bleState || 'disconnected';

  $('deviceHint').textContent = s2.connected
    ? `Connected to ${pairedName || 'your TimeFlip'}`
    : pairedName
      ? 'Reconnecting to your TimeFlip…'
      : 'Searching for your TimeFlip…';

  const faceEl = $('faceBig');
  const face = s2.currentFacet > 0 ? s2.currentFacet : s2.deviceFacet;
  const label = $('faceLabel');
  if (s2.paused) {
    // Paused overrides everything else: no time is being logged.
    faceEl.textContent = 'Paused';
    faceEl.className = 'face idle';
    label.textContent = 'Tracking is paused — no time is being logged.';
  } else if (s2.tracking) {
    // Actually logging time — show the Adventure, no redundant "Tracking · face"
    // line. The label row stays (empty) so the card height doesn't change.
    faceEl.textContent = s2.adventureName || `Face ${s2.currentFacet}`;
    faceEl.className = 'face' + (s2.adventureName ? ' name' : '');
    label.textContent = '';
  } else if (face > 0) {
    // A face is up but we are NOT logging it — say exactly why.
    faceEl.textContent = `Face ${face}`;
    faceEl.className = 'face idle';
    label.textContent = s2.notTrackingReason || 'This face isn’t set to track time';
  } else {
    faceEl.textContent = '–';
    faceEl.className = 'face idle';
    label.textContent = s2.connected ? 'No face detected' : 'Looking for your TimeFlip…';
  }

  // Status pill: Disconnected (red) / Paused (amber) / Tracking (green) /
  // Connected but idle (blue).
  const pill = $('statusPill');
  if (!s2.connected) {
    pill.textContent = 'Disconnected';
    pill.className = 'status-pill red';
  } else if (s2.paused) {
    pill.textContent = 'Paused';
    pill.className = 'status-pill amber';
  } else if (s2.tracking) {
    pill.textContent = 'Tracking';
    pill.className = 'status-pill green';
  } else {
    pill.textContent = 'Connected';
    pill.className = 'status-pill blue';
  }

  // Pause/Resume button: label + intent reflect the current state. Disabled
  // until we're connected (there's nothing to pause otherwise).
  const pauseBtn = $('pauseBtn');
  pauseBtn.textContent = s2.paused ? 'Resume tracking' : 'Pause tracking';
  pauseBtn.className = s2.paused ? 'resume' : '';
  pauseBtn.disabled = !s2.connected && !s2.paused;

  // Practice mode — make it obvious this time won't reach payroll.
  $('testingNotice').classList.toggle('hidden', !s2.isTestingTarget);

  // Using someone else's device — time still logs as you, but faces are theirs.
  const ownerWarn = $('ownerWarn');
  if (s2.ownerWarning) {
    ownerWarn.textContent = '⚠ ' + s2.ownerWarning;
    ownerWarn.classList.remove('hidden');
  } else {
    ownerWarn.classList.add('hidden');
  }

  // A save to Airtable that's stuck retrying (or given up) is worth surfacing
  // — but not for a brief blip already absorbed silently, so wait 30s before
  // showing anything. Dismissed per-occurrence (see dismissedWriteStatusSince).
  const writeWarn = $('writeWarn');
  const writeStuckMs = s2.writeStatusSince ? Date.now() - s2.writeStatusSince : 0;
  const dismissed = s2.writeStatusSince && s2.writeStatusSince === dismissedWriteStatusSince;
  if (s2.writeStatus === 'blocked' && writeStuckMs > 30000 && !dismissed) {
    $('writeWarnText').textContent = "⚠ Couldn't save to Airtable — this needs attention (see the log, or ask an admin).";
    writeWarn.classList.remove('hidden');
  } else if (s2.writeStatus === 'retrying' && writeStuckMs > 30000 && !dismissed) {
    $('writeWarnText').textContent = '⚠ Saving to Airtable is taking a while — retrying automatically, nothing is lost.';
    writeWarn.classList.remove('hidden');
  } else {
    writeWarn.classList.add('hidden');
  }

  // Entries the app deliberately left without an End time because it lost
  // track of when they ended — the person needs to set those in Airtable.
  const needsEnd = s2.needsEnd || [];
  const needsEndWarn = $('needsEndWarn');
  if (needsEnd.length) {
    const when = (ms) =>
      new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const lines = needsEnd.map((e) => `• ${e.label} — started ${when(e.startMs)} (${e.reason})`);
    $('needsEndText').textContent =
      `⚠ The app lost track of when ${needsEnd.length === 1 ? 'this entry' : 'these entries'} ended, ` +
      `so the End is blank — please set it in Airtable:\n${lines.join('\n')}`;
    needsEndWarn.classList.remove('hidden');
  } else {
    needsEndWarn.classList.add('hidden');
  }

  // Pills under the Adventure name: billable role (distinguishes two faces on
  // the same project) and, if set, the associated Deliverable.
  setChip('roleChip', s2.tracking && s2.billableRoleName);
  setChip('deliverableChip', s2.tracking && s2.deliverableName);

  $('sessionStart').textContent = fmtTime(s2.sessionStartMs);
  $('lastSynced').textContent = s2.lastSyncedMs
    ? new Date(s2.lastSyncedMs).toLocaleString([], {
        month: 'short',
        day: 'numeric',
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';

  if (s2.error) showFatal('Heads up: ' + s2.error);
}

function tickElapsed() {
  if (snapshot && snapshot.tracking && snapshot.sessionStartMs) {
    const sec = Math.floor((Date.now() - snapshot.sessionStartMs) / 1000);
    const h = String(Math.floor(sec / 3600)).padStart(2, '0');
    const m = String(Math.floor((sec % 3600) / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    $('elapsed').textContent = `${h}:${m}:${s}`;
  } else {
    $('elapsed').textContent = '';
  }
}

function showFatal(msg) {
  $('fatal').textContent = msg;
  $('fatal').classList.remove('hidden');
}

// ---------- setup view ----------

let people = []; // [{userId, name}] for the "your name" dropdown

function prefillSetup(settings) {
  if (!settings) return;
  window.__savedUserId = settings.selectedUserId || '';
  window.__savedRecordId = settings.timeflipRecordId || '';
  $('manualDevice').checked = !!settings.timeflipRecordId;
  $('bleName').value = settings.bleNamePrefix || 'TimeFlip';
  $('minSession').value = settings.minSessionSeconds ?? 30;
  $('pauseFaces').value = (settings.pauseFaces || []).join(', ');
  // Development mode = save to Hours Testing (i.e. NOT production). Production
  // (real Hours) is the default.
  $('devMode').checked = settings.useProduction === false;
  updateOverrideVisibility();
}

function setMsg(el, text, kind) {
  el.textContent = text;
  el.className = 'msg ' + (kind || '');
  el.classList.remove('hidden');
}

/** Load the "select your name" list (and the override device list) from the shared token. */
async function loadPeople() {
  const sel = $('personSelect');
  sel.disabled = true;
  sel.innerHTML = '<option value="">Loading names…</option>';
  try {
    const res = await window.timeflip.loadPeople();
    if (!res.ok) {
      sel.innerHTML = '<option value="">Couldn’t load names</option>';
      setMsg($('loadMsg'), res.error, 'error');
      return;
    }
    people = res.people || [];
    sel.innerHTML = '<option value="">Select your name…</option>';
    for (const p of people) {
      const o = document.createElement('option');
      o.value = p.userId;
      o.textContent = p.name;
      sel.appendChild(o);
    }
    if (window.__savedUserId) sel.value = window.__savedUserId;
    sel.disabled = false;

    // Override device list (Advanced → "use a specific TimeFlip setup").
    const dsel = $('deviceSelect');
    dsel.innerHTML = '<option value="">Choose a TimeFlip setup…</option>';
    window.__deviceAssignee = {};
    for (const d of res.devices || []) {
      const o = document.createElement('option');
      o.value = d.recordId;
      o.textContent = d.label;
      dsel.appendChild(o);
      window.__deviceAssignee[d.recordId] = d.assigneeUserId || null;
    }
    if (window.__savedRecordId) dsel.value = window.__savedRecordId;

    $('loadMsg').classList.add('hidden');
    refreshDeviceWarning();
    refreshSaveEnabled();
  } catch (err) {
    setMsg($('loadMsg'), err.message, 'error');
  }
}

function updateOverrideVisibility() {
  $('deviceSelect').classList.toggle('hidden', !$('manualDevice').checked);
  refreshDeviceWarning();
}

function refreshSaveEnabled() {
  // The only thing required to start is having picked a name.
  $('saveBtn').disabled = !$('personSelect').value;
}

/** Warn when the manual override points at a setup belonging to someone else. */
function refreshDeviceWarning() {
  const el = $('deviceWarn');
  const rec = $('manualDevice').checked ? $('deviceSelect').value : '';
  const assignee = (window.__deviceAssignee || {})[rec];
  const me = $('personSelect').value;
  if (rec && assignee && me && assignee !== me) {
    el.innerHTML =
      "⚠ That setup belongs to someone else. Your time still logs under <b>your own name</b>, " +
      "but its faces' Adventures and Billable Roles are theirs.";
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}

async function saveSettings() {
  const useProduction = !$('devMode').checked;
  const pauseFaces = $('pauseFaces')
    .value.split(',')
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isInteger(n));
  const nameSel = $('personSelect');
  const settings = {
    selectedUserId: nameSel.value,
    selectedPersonName: nameSel.selectedIndex > 0 ? nameSel.options[nameSel.selectedIndex].text : '',
    // A value = deliberately use a specific setup; empty = the one assigned to me.
    timeflipRecordId: $('manualDevice').checked ? $('deviceSelect').value : '',
    useProduction,
    bleNamePrefix: $('bleName').value.trim() || 'TimeFlip',
    minSessionSeconds: parseInt($('minSession').value, 10) || 30,
    pauseFaces,
  };
  const btn = $('saveBtn');
  btn.disabled = true;
  btn.textContent = 'Starting…';
  setMsg($('saveMsg'), 'Saving and connecting…', '');
  try {
    const res = await window.timeflip.saveSettings(settings);
    if (res && res.ok) {
      $('fatal').classList.add('hidden');
      show('status');
    } else {
      setMsg($('saveMsg'), (res && res.error) || 'Something went wrong.', 'error');
    }
  } catch (err) {
    setMsg($('saveMsg'), err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save & start tracking';
    refreshSaveEnabled();
  }
}

// ---------- device picker ----------

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
}

function renderDevices(list) {
  if (list) devices = list;
  const el = $('deviceList');
  if (!devices.length) {
    el.innerHTML = '<div class="muted-row">Scanning… flip the die to wake it.</div>';
    return;
  }
  // Show likely-TimeFlip devices first.
  const sorted = [...devices].sort((a, b) => (/timeflip/i.test(b.name || '') ? 1 : 0) - (/timeflip/i.test(a.name || '') ? 1 : 0));
  el.innerHTML = '';
  for (const d of sorted) {
    const row = document.createElement('button');
    row.className = 'device-row';
    const likely = /timeflip/i.test(d.name || '');
    row.innerHTML =
      `<span class="dn">${escapeHtml(d.name || '(unnamed device)')}${likely ? ' <span class="tag">TimeFlip?</span>' : ''}</span>` +
      `<span class="di">${escapeHtml((d.id || '').slice(0, 8))}…</span>`;
    row.addEventListener('click', () => pickDevice(d.id));
    el.appendChild(row);
  }
}

function pickerMsg(text, isError) {
  const el = $('pickerMsg');
  el.textContent = text;
  el.className = isError ? 'msg error' : 'hint';
}

async function openPicker() {
  $('devicePicker').classList.remove('hidden');
  pickerMsg('Don’t see it? Flip the die to wake it, and make sure it isn’t connected to the phone app or another program.', false);
  renderDevices(await window.timeflip.listDevices());
}
function closePicker() {
  $('devicePicker').classList.add('hidden');
}
async function pickDevice(id) {
  const res = await window.timeflip.chooseDevice(id);
  if (res && res.ok) pickerMsg('Connecting…', false);
  else pickerMsg((res && res.error) || 'Could not select that device.', true);
}

window.timeflip.onDevices(renderDevices);
window.timeflip.onPaired((d) => {
  pairedName = (d && d.deviceName) || pairedName;
  closePicker();
  render(snapshot);
});
window.timeflip.onWrongDevice((d) => {
  pickerMsg(`“${(d && d.deviceName) || 'That device'}” isn’t a TimeFlip — pick another.`, true);
});

$('chooseDeviceBtn').addEventListener('click', openPicker);
$('cancelPickBtn').addEventListener('click', async () => {
  await window.timeflip.cancelPairing();
  closePicker();
});
$('forgetBtn').addEventListener('click', async () => {
  pairedName = '';
  await window.timeflip.forgetDevice();
  openPicker();
});

// ---------- wiring ----------

window.timeflip.onSnapshot(render);
window.timeflip.onFatal(showFatal);
window.timeflip.onShowSetup(() => show('setup'));

$('settingsBtn').addEventListener('click', () => show('setup'));
$('personSelect').addEventListener('change', () => {
  refreshDeviceWarning();
  refreshSaveEnabled();
});
$('deviceSelect').addEventListener('change', refreshDeviceWarning);
$('manualDevice').addEventListener('change', updateOverrideVisibility);
$('saveBtn').addEventListener('click', saveSettings);

$('writeWarnDismiss').addEventListener('click', () => {
  if (snapshot) dismissedWriteStatusSince = snapshot.writeStatusSince;
  render(snapshot);
});

$('needsEndDismiss').addEventListener('click', async () => {
  const next = await window.timeflip.dismissNeedsEnd();
  render(next);
});

$('pauseBtn').addEventListener('click', async () => {
  const btn = $('pauseBtn');
  const wantPause = !(snapshot && snapshot.paused);
  btn.disabled = true;
  btn.textContent = wantPause ? 'Pausing…' : 'Resuming…';
  try {
    const res = await window.timeflip.setPaused(wantPause);
    if (res && res.ok) {
      render(res.snapshot);
    } else {
      setMsg($('actionMsg'), (res && res.error) || 'Could not change tracking.', 'error');
      setTimeout(() => $('actionMsg').classList.add('hidden'), 6000);
      render(snapshot); // restore button from last known state
    }
  } catch (err) {
    setMsg($('actionMsg'), err.message, 'error');
    render(snapshot);
  }
});

$('reconcileBtn').addEventListener('click', async () => {
  const btn = $('reconcileBtn');
  btn.disabled = true;
  btn.textContent = 'Syncing…';
  try {
    render(await window.timeflip.reconcileNow());
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sync past time';
  }
});

// Re-read the face setup from Airtable (after editing faces mid-session).
$('resyncBtn').addEventListener('click', async () => {
  const btn = $('resyncBtn');
  btn.disabled = true;
  btn.textContent = 'Reloading…';
  try {
    const res = await window.timeflip.resyncFaces();
    if (res && res.ok) {
      render(res.snapshot);
      const n = res.snapshot && res.snapshot.faceCount;
      setMsg($('actionMsg'), `Faces reloaded from Airtable${n != null ? ` (${n} faces)` : ''}.`, 'ok');
    } else {
      setMsg($('actionMsg'), (res && res.error) || 'Reload failed.', 'error');
    }
  } catch (err) {
    setMsg($('actionMsg'), err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Resync faces';
    setTimeout(() => $('actionMsg').classList.add('hidden'), 6000);
  }
});

(async function boot() {
  const state = await window.timeflip.getState();
  pairedName = (state.settings && state.settings.bleDeviceName) || '';
  prefillSetup(state.settings);

  // The shared token is baked into the build — load the name list right away.
  loadPeople();

  refreshSaveEnabled();
  if (state.configured) {
    render(state.snapshot);
    show('status');
  } else {
    show('setup');
  }
})();

setInterval(tickElapsed, 1000);
