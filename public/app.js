'use strict';

const PAGE_SIZE = 60;

const el = (id) => document.getElementById(id);
const state = {
  status: null,
  rows: [],
  page: 0,
  query: '',
  statusFilter: '',
  previewKey: '',
  pollTimer: null,
  testSent: false,
};

function toast(message, kind) {
  const box = el('toast');
  box.textContent = message;
  box.className = 'toast ' + (kind || '');
  box.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { box.hidden = true; }, kind === 'error' ? 12000 : 7000);
}

async function api(path, options) {
  const response = await fetch(path, options);
  let payload = {};
  try { payload = await response.json(); } catch (error) { payload = {}; }
  if (!response.ok) {
    const error = new Error(payload.error || ('Request failed (' + response.status + ')'));
    error.payload = payload;
    throw error;
  }
  return payload;
}

function pill(text, tone) {
  return '<span class="pill ' + (tone || '') + '">' + text + '</span>';
}

function renderPills() {
  const status = state.status;
  if (!status) return;
  const template = status.template;
  const campaign = status.campaign;
  const parts = [];
  parts.push(status.config.smtpConfigured
    ? pill('SMTP ' + status.config.smtpHost + ':' + status.config.smtpPort, 'ok')
    : pill('SMTP not configured', 'warn'));
  parts.push(template.ok ? pill('Template OK', 'ok') : pill('Template problem', 'bad'));
  if (campaign) parts.push(pill(campaign.mode === 'dry-run' ? 'Dry run' : 'Live', campaign.mode === 'dry-run' ? 'warn' : 'ok'));
  el('pills').innerHTML = parts.join('');
}

function chip(label, value, tone) {
  return '<div class="chip ' + (tone || '') + '"><span>' + label + '</span><strong>' + value + '</strong></div>';
}

function renderTemplate() {
  const box = el('templateInfo');
  const template = state.status && state.status.template;
  if (!template) {
    box.className = 'templateInfo mono';
    box.textContent = 'Not checked yet.';
    return;
  }
  if (!template.ok) {
    box.className = 'templateInfo mono bad';
    box.textContent = 'Problem: ' + template.error;
    return;
  }
  box.className = 'templateInfo mono';
  const lines = [
    escapeHtml(template.file),
    template.length.toLocaleString() + ' characters · greeting “' + escapeHtml(template.salutation || '') + ' ' + 'Participant,”',
  ];
  if (template.title) lines.push('Title: ' + escapeHtml(template.title));
  if (template.warnings && template.warnings.length) {
    lines.push('<span class="warnText">' + escapeHtml(template.warnings.join(' · ')) + '</span>');
  }
  box.innerHTML = lines.join('<br>');
}

/** The approve gate is keyed to the template too: a new template needs a new test email. */
function testGateKey() {
  const campaign = state.status && state.status.campaign;
  if (!campaign) return '';
  const template = state.status && state.status.template;
  const fingerprint = template && template.ok ? template.file + '@' + (template.modifiedAt || 0) : 'none';
  return 'z26-test-sent-' + campaign.id + '-' + fingerprint;
}

function renderCampaign() {
  const status = state.status;
  const campaign = status && status.campaign;
  el('campaignCard').hidden = !campaign;
  el('freshWrap').hidden = !campaign;
  // The preview stays visible without a list so an uploaded template can be checked at once.
  el('review').hidden = false;
  el('review').classList.toggle('single', !campaign);
  el('recipientsCard').hidden = !campaign;
  if (!campaign) return;

  const counts = campaign.counts || {};
  const tally = campaign.tally || {};
  el('chips').innerHTML = [
    chip('Excel rows', counts.totalRecords || 0),
    chip('Valid', counts.validRecipients || 0),
    chip('Duplicates removed', counts.duplicateSkipped || 0),
    chip('Invalid skipped', counts.invalidSkipped || 0),
    chip('Sent', tally.sent || 0, 'ok'),
    chip('Failed', tally.failed || 0, (tally.failed ? 'bad' : '')),
    chip('Pending', tally.pending || 0),
  ].join('');

  el('meta').innerHTML =
    '<strong>' + escapeHtml(campaign.sourceFile || '') + '</strong> · ' +
    'from <strong>' + escapeHtml(campaign.sender || 'sender not set') + '</strong> · ' +
    'subject “' + escapeHtml(campaign.subject || '') + '”' +
    (status.template && status.template.ok
      ? ' · template “' + escapeHtml(status.template.file) + '”'
      : '');

  const runner = status.runner || {};
  const run = campaign.run || {};
  const running = runner.busy || run.state === 'running';
  const banner = el('banner');
  banner.hidden = false;
  banner.className = 'banner';

  if (running) {
    banner.classList.add('info');
    banner.textContent = 'Sending in progress — emails go out one at a time. Keep this window and the terminal open.';
  } else if (run.state === 'halted') {
    banner.classList.add('bad');
    banner.textContent = 'Stopped: ' + (run.haltReason || 'the provider refused to continue') + ' Approve again after fixing it to resume from the next unsent recipient.';
  } else if (run.state === 'paused') {
    banner.classList.add('warn');
    banner.textContent = run.haltReason || 'Paused.';
  } else if (run.state === 'done') {
    banner.classList.add('ok');
    banner.textContent = 'Campaign finished. Report files are in the data folder.';
  } else {
    banner.hidden = true;
  }

  const { sent = 0, failed = 0, pending = 0, total = 0 } = tally;
  el('stopBtn').hidden = !running;
  el('approveBtn').textContent = sent + failed > 0 ? 'Approve & continue sending' : 'Approve & start sending';
  el('approveBtn').disabled = !canApprove(campaign, running);
  el('approveHint').textContent = approveHint(campaign, running);

  const progressWrap = el('progressWrap');
  progressWrap.hidden = !(running || run.state === 'paused' || run.state === 'halted' || run.state === 'done');
  const done = sent + failed;
  const percent = total ? Math.round((done / total) * 100) : 0;
  el('barFill').style.width = Math.min(100, percent) + '%';
  el('barFill').className = run.state === 'halted' ? 'bad' : (run.state === 'done' ? 'ok' : '');
  const current = runner.progress && runner.progress.currentEmail;
  el('progressText').textContent =
    done + ' of ' + total + ' processed · ' + sent + ' sent · ' + failed + ' failed · ' + pending + ' pending' +
    (current && running ? ' · sending to ' + current : '') +
    (runner.progress && runner.progress.note ? ' · ' + runner.progress.note : '');

  const invalid = campaign.invalid || [];
  const duplicates = campaign.duplicates || [];
  el('skipped').hidden = invalid.length === 0 && duplicates.length === 0;
  if (!el('skipped').hidden) {
    const rows = [
      ...invalid.map((row) => ({ ...row, kind: 'Invalid' })),
      ...duplicates.map((row) => ({ ...row, kind: 'Duplicate' })),
    ];
    el('skippedBody').innerHTML =
      '<table class="mini"><thead><tr><th>Row</th><th>Type</th><th>Name</th><th>Email</th><th>Reason</th></tr></thead><tbody>' +
      rows.map((row) =>
        '<tr><td>' + row.excelRow + '</td><td>' + row.kind + '</td><td>' + escapeHtml(row.name || '—') +
        '</td><td>' + escapeHtml(row.email || '—') + '</td><td>' + escapeHtml(row.reason || '') + '</td></tr>'
      ).join('') +
      '</tbody></table>';
  }
}

function canApprove(campaign, running) {
  if (running) return false;
  if (campaign.mode !== 'live') return false;
  if (!state.status.config.smtpConfigured) return false;
  if (!state.testSent) return false;
  const tally = campaign.tally || {};
  return (tally.pending || 0) + (tally.failed || 0) > 0;
}

function approveHint(campaign, running) {
  if (running) return 'Sending right now. Use “Stop after current email” to pause.';
  if (campaign.mode !== 'live') return 'This list is loaded in dry-run mode. Upload it again with dry run off to enable sending.';
  if (!state.status.config.smtpConfigured) return 'Fill in SMTP_HOST and the credentials in .env, then restart the app.';
  if (!state.testSent) return 'Send a test email first and check the greeting, images and links.';
  const tally = campaign.tally || {};
  if ((tally.pending || 0) + (tally.failed || 0) === 0) return 'Nothing left to send — everyone in this list is already sent or skipped.';
  return '';
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

async function refreshStatus() {
  state.status = await api('/api/status');
  if (state.status.campaign) {
    document.getElementById('testEmail').value =
      document.getElementById('testEmail').value || state.status.campaign.testEmail || '';
  }
  state.testSent = state.status.campaign ? sessionStorage.getItem(testGateKey()) === '1' : false;
  renderPills();
  renderTemplate();
  renderCampaign();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  const busy = state.status && (state.status.runner.busy || (state.status.campaign && state.status.campaign.run.state === 'running'));
  state.pollTimer = setTimeout(async () => {
    try {
      const previousSent = state.status && state.status.campaign ? state.status.campaign.tally.sent : 0;
      await refreshStatus();
      const nowSent = state.status && state.status.campaign ? state.status.campaign.tally.sent : 0;
      if (nowSent !== previousSent) refreshRecipients();
      if (!busy && state.status.campaign && ['done', 'halted', 'paused'].includes(state.status.campaign.run.state)) {
        refreshRecipients();
      }
    } catch (error) {
      // keep polling quietly on transient errors
    }
  }, busy ? 2000 : 8000);
}

async function refreshRecipients() {
  const payload = await api('/api/recipients');
  state.rows = payload.rows || [];
  renderTable();
  if (!state.previewKey && state.rows.length) {
    const first = state.rows.find((row) => row.active !== false) || state.rows[0];
    showPreview(first.emailKey);
  }
}

function filteredRows() {
  const query = state.query.trim().toLowerCase();
  return state.rows.filter((row) => {
    if (state.statusFilter && row.status !== state.statusFilter) return false;
    if (!query) return true;
    return (row.name || '').toLowerCase().includes(query) || (row.email || '').toLowerCase().includes(query);
  });
}

function renderTable() {
  const rows = filteredRows();
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  if (state.page >= pages) state.page = pages - 1;
  const slice = rows.slice(state.page * PAGE_SIZE, state.page * PAGE_SIZE + PAGE_SIZE);

  const tbody = el('table').querySelector('tbody');
  tbody.innerHTML = slice.map((row) => {
    const tone = row.status === 'Sent' ? 'ok' : row.status === 'Failed' ? 'bad' : row.status === 'Pending' ? 'warn' : '';
    const detail = row.errorMessage || (row.timestamp ? new Date(row.timestamp).toLocaleString() : '');
    return '<tr data-key="' + escapeHtml(row.emailKey) + '" class="' + (row.active === false ? 'inactive' : '') + '">' +
      '<td>' + escapeHtml(row.name) + '</td>' +
      '<td class="mono">' + escapeHtml(row.email) + '</td>' +
      '<td><span class="tag ' + tone + '">' + escapeHtml(row.status || 'Pending') + '</span></td>' +
      '<td class="num">' + (row.attempts || 0) + '</td>' +
      '<td class="detail">' + escapeHtml(detail) + '</td>' +
      '</tr>';
  }).join('');

  el('pageInfo').textContent = 'Page ' + (state.page + 1) + ' of ' + pages + ' · ' + rows.length + ' shown of ' + state.rows.length;
  el('prev').disabled = state.page === 0;
  el('next').disabled = state.page >= pages - 1;
}

async function showPreview(emailKey) {
  const key = emailKey || '';
  try {
    const payload = await api('/api/preview' + (key ? '?key=' + encodeURIComponent(key) : ''));
    state.previewKey = key;
    const who = payload.email
      ? 'Personalised for ' + payload.name + ' <' + payload.email + '>'
      : 'Sample preview for “' + payload.name + '” — load a participant list to preview a real recipient';
    const file = payload.template && payload.template.file ? ' · template “' + payload.template.file + '”' : '';
    el('previewWho').textContent = who + ' · greeting: “' + payload.greeting + '”' + file;
    el('preview').srcdoc = payload.html;
  } catch (error) {
    toast(error.message, 'error');
  }
}

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.readAsDataURL(file);
  });
}

async function uploadTemplate() {
  const input = el('templateFile');
  if (!input.files || !input.files.length) {
    toast('Choose the email template .html file first.', 'error');
    return;
  }
  const button = el('templateBtn');
  const file = input.files[0];
  button.disabled = true;
  el('templateMsg').className = 'msg';
  el('templateMsg').textContent = 'Checking template…';

  try {
    const base64 = await readAsBase64(file);
    const payload = await api('/api/template', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: file.name, dataBase64: base64 }),
    });

    const template = payload.template;
    el('templateMsg').className = 'msg';
    el('templateMsg').textContent =
      file.name + ' is now in use — ' + template.length.toLocaleString() + ' characters, greeting “' +
      template.salutation + ' Participant,”';
    input.value = '';

    if (payload.warnings && payload.warnings.length) {
      toast('Template loaded, with warnings: ' + payload.warnings.join(' · '), 'warn');
    } else {
      toast('Template loaded. Send a test email before approving.', 'ok');
    }

    await refreshStatus();
    // Always reload the preview so it shows the template that is now active.
    await showPreview(state.previewKey);
  } catch (error) {
    const text = error.message + (error.payload && error.payload.hint ? ' ' + error.payload.hint : '');
    // Keep the reason next to the button too: an unnoticed toast looked like a silent failure.
    el('templateMsg').className = 'msg bad';
    el('templateMsg').textContent = text;
    toast(text, 'error');
  } finally {
    button.disabled = false;
  }
}

async function upload() {
  const fileInput = el('file');
  if (!fileInput.files || !fileInput.files.length) {
    toast('Choose the participant .xlsx file first.', 'error');
    return;
  }
  const testEmail = el('testEmail').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(testEmail)) {
    toast('Enter a valid test email address — the test email is required before approval.', 'error');
    return;
  }

  const button = el('uploadBtn');
  button.disabled = true;
  el('uploadMsg').textContent = 'Reading spreadsheet…';

  try {
    const file = fileInput.files[0];
    const base64 = await readAsBase64(file);

    const payload = await api('/api/campaign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: file.name,
        dataBase64: base64,
        testEmail,
        dryRun: el('dryRun').checked,
        fresh: el('fresh').checked,
      }),
    });

    const counts = payload.campaign.counts;
    el('uploadMsg').textContent =
      counts.validRecipients + ' valid recipients · ' + counts.duplicateSkipped + ' duplicates · ' +
      counts.invalidSkipped + ' invalid · ' + counts.totalRecords + ' rows read';

    toast(
      'List loaded: ' + counts.validRecipients + ' recipients ready' +
      (payload.campaign.mode === 'dry-run' ? ' (dry run).' : '. Send a test email, then approve.'),
      'ok'
    );
    if (payload.template && payload.template.warnings && payload.template.warnings.length) {
      toast('Template warnings: ' + payload.template.warnings.join(' · '), 'error');
    }
    state.testSent = false;
    state.page = 0;
    state.previewKey = '';
    await refreshStatus();
    await refreshRecipients();
  } catch (error) {
    el('uploadMsg').textContent = '';
    toast(error.message + (error.payload && error.payload.hint ? ' ' + error.payload.hint : ''), 'error');
  } finally {
    button.disabled = false;
  }
}

async function sendTest() {
  const to = el('testEmail').value.trim();
  if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(to)) {
    toast('Enter a valid test email address.', 'error');
    return;
  }
  const button = el('testBtn');
  button.disabled = true;
  try {
    const payload = await api('/api/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to, key: state.previewKey || '' }),
    });
    state.testSent = true;
    if (state.status.campaign) sessionStorage.setItem(testGateKey(), '1');
    toast(payload.message, payload.mode === 'preview' ? 'warn' : 'ok');
    await refreshStatus();
  } catch (error) {
    toast(error.message, 'error');
  } finally {
    button.disabled = false;
  }
}

async function approve() {
  const campaign = state.status.campaign;
  const tally = campaign.tally;
  const remaining = (tally.pending || 0) + (tally.failed || 0);
  const confirmed = window.confirm(
    'Send personalised emails now?\n\n' +
    'Recipients: ' + remaining + '\n' +
    'From: ' + campaign.sender + '\n' +
    'Subject: ' + campaign.subject + '\n\n' +
    'Emails are sent one at a time with a ' + state.status.config.delaySeconds + 's delay. ' +
    'Recipients already marked Sent are never contacted again.'
  );
  if (!confirmed) return;

  const button = el('approveBtn');
  button.disabled = true;
  try {
    await api('/api/approve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    toast('Sending started. Keep this window open.', 'ok');
    await refreshStatus();
  } catch (error) {
    toast(error.message, 'error');
    await refreshStatus();
  }
}

async function stop() {
  try {
    await api('/api/stop', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    toast('Stopping after the current email…', 'warn');
    await refreshStatus();
  } catch (error) {
    toast(error.message, 'error');
  }
}

async function generateReport() {
  try {
    const payload = await api('/api/report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const summary = payload.summary;
    toast('Report written: ' + summary.successfullyAccepted + ' sent, ' + summary.failed + ' failed, ' + summary.pending + ' pending.', 'ok');
    await refreshStatus();
  } catch (error) {
    toast(error.message, 'error');
  }
}

el('uploadBtn').addEventListener('click', upload);
el('templateBtn').addEventListener('click', uploadTemplate);
el('testBtn').addEventListener('click', sendTest);
el('approveBtn').addEventListener('click', approve);
el('stopBtn').addEventListener('click', stop);
el('reportBtn').addEventListener('click', generateReport);
el('search').addEventListener('input', (event) => { state.query = event.target.value; state.page = 0; renderTable(); });
el('statusFilter').addEventListener('change', (event) => { state.statusFilter = event.target.value; state.page = 0; renderTable(); });
el('prev').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); renderTable(); });
el('next').addEventListener('click', () => { state.page += 1; renderTable(); });
el('table').addEventListener('click', (event) => {
  const row = event.target.closest('tr[data-key]');
  if (row) showPreview(row.getAttribute('data-key'));
});

(async () => {
  try {
    await refreshStatus();
    if (state.status.campaign) {
      state.testSent = sessionStorage.getItem(testGateKey()) === '1';
      await refreshRecipients();
      renderCampaign();
    } else {
      await showPreview('');
    }
  } catch (error) {
    toast('Could not reach the app server: ' + error.message, 'error');
  }
})();
