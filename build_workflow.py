#!/usr/bin/env python3
"""Builds the importable n8n workflow JSON for the ZENITH'26 bulk email campaign.

The email HTML is read from ZENITH26_Email_Template.html and embedded verbatim in the
"Load Email Template" node, so the workflow always uses the supplied template text.
"""
import json
import pathlib
import uuid

ROOT = pathlib.Path(__file__).parent
TEMPLATE = (ROOT / "ZENITH26_Email_Template.html").read_text(encoding="utf-8")
OUT = ROOT / "zenith26-bulk-email.n8n.json"

nodes = []


def nid(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "zenith26:" + name))


def node(name, ntype, version, params, pos, **extra):
    n = {
        "parameters": params,
        "id": nid(name),
        "name": name,
        "type": ntype,
        "typeVersion": version,
        "position": pos,
    }
    n.update(extra)
    nodes.append(n)
    return name


# --------------------------------------------------------------------------------------
# Code node sources
# --------------------------------------------------------------------------------------

SETTINGS = r"""
// ============================================================================
// ZENITH'26 bulk email - central configuration
// Set fromEmail once (and dataDir if needed), then save the workflow.
// ============================================================================
const CONFIG = {
  // REQUIRED: your organization's official sending address. It must be an address
  // the SMTP / Microsoft 365 / Google Workspace account attached to the two email
  // nodes is allowed to send as.
  fromEmail: '',

  subject: 'You Took on ZENITH\u201925. Ready for What\u2019s Next?',

  batchSize: 1,          // recipients handed to the loop per pass - keep 1 for one email at a time
  delaySeconds: 3,       // pause between two emails
  cooldownSeconds: 300,  // extra pause after the provider answers with a rate limit
  maxRetries: 2,         // attempts per recipient across runs before it stays Failed
  maxPerHour: 0,         // 0 = no cap. Set to your provider's hourly sending limit.
  maxPerDay: 0,          // 0 = no cap. Set to your provider's daily sending limit.

  // Folder that holds the persistent sending log + the Excel report.
  // It must already exist. Windows example below; on Linux/macOS use e.g.
  // '/home/node/zenith26-email' (n8n Cloud only allows paths under /home/node).
  dataDir: 'C:\\zenith26-email',

  // 0 = render the personalised HTML for every recipient in dry-run
  // (complete but heavy for 900 rows; set e.g. 25 to keep executions light).
  previewHtmlLimit: 0,
};

const form = $input.first().json || {};

// Form answers are matched on their label, so a re-labelled field still works.
const readField = (needle) => {
  const want = String(needle).toLowerCase();
  for (const key of Object.keys(form)) {
    if (key.toLowerCase().replace(/[^a-z]/g, '').includes(want)) return form[key];
  }
  return undefined;
};

const dryRaw = readField('dry');
const dryRun = String(dryRaw === undefined || dryRaw === null ? 'true' : dryRaw).toLowerCase() !== 'false';
const testEmail = String(readField('test') || '').trim();

const fromEmail = String(CONFIG.fromEmail || '').trim();
if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(fromEmail)) {
  throw new Error('Campaign Settings: fromEmail is empty or not a valid address. Open the "Campaign Settings" node, set fromEmail to the organization\'s official sending address, save, and run again. Nothing was sent.');
}

const joinPath = (dir, file) => {
  const d = String(dir || '.');
  return /[\\/]$/.test(d) ? d + file : d + (d.includes('\\') ? '\\' : '/') + file;
};

return [{
  json: {
    ...CONFIG,
    fromEmail,
    dryRun,
    testEmail,
    hasTestEmail: testEmail.length > 0,
    logFile: joinPath(CONFIG.dataDir, 'zenith26-sending-log.json'),
    reportFile: joinPath(CONFIG.dataDir, 'zenith26-sending-log.xlsx'),
    summaryFile: joinPath(CONFIG.dataDir, 'zenith26-final-report.json'),
    runStartedAt: new Date().toISOString(),
  },
}];
"""

NORMALIZE = r"""
// The upload form puts each file under a binary key derived from its field label.
// Find the spreadsheet (and an optional HTML override), then expose the sheet as "data".
const item = $input.first();
const binary = item.binary || {};
const keys = Object.keys(binary);

const byExtension = (extensions) => keys.find((k) => {
  const name = String((binary[k] && binary[k].fileName) || '').toLowerCase();
  return extensions.some((ext) => name.endsWith(ext));
});

const sheetKey = byExtension(['.xlsx']);
if (!sheetKey) {
  throw new Error('No .xlsx file arrived with the form. Upload the participants sheet in the "Recipient Excel file" field. The first row must contain the headers Name and Email. Nothing was sent.');
}

const htmlKey = byExtension(['.html', '.htm']);
let templateHtml = '';
if (htmlKey) {
  const buffer = await this.helpers.getBinaryDataBuffer(0, htmlKey);
  templateHtml = buffer.toString('utf8');
}

return [{
  json: {
    sourceFileName: (binary[sheetKey] && binary[sheetKey].fileName) || 'recipients.xlsx',
    templateOverrideProvided: Boolean(htmlKey),
    templateHtml,
  },
  binary: { data: binary[sheetKey] },
}];
"""

LOAD_TEMPLATE = (
    r"""
// Loads the ZENITH'26 HTML email. An HTML file uploaded with the form wins;
// otherwise the copy embedded below (identical to ZENITH26_Email_Template.html) is used.
// The email body is never rewritten here - only the greeting is personalised later.
const EMBEDDED_TEMPLATE = __DEFAULT_TEMPLATE__;

const items = $input.all();
const uploaded = String((($('Normalize Upload').first().json || {}).templateHtml) || '').trim();
const html = uploaded || EMBEDDED_TEMPLATE;
const source = uploaded ? 'uploaded with the form' : 'embedded in this workflow (ZENITH26_Email_Template.html)';

if (html.length < 2000) {
  throw new Error('The HTML email body is only ' + html.length + ' characters long, so it looks empty or truncated. Sending stopped before anything was sent.');
}
if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html)) {
  throw new Error('The HTML email body is not a complete HTML document (missing <html> or </html>). Sending stopped before anything was sent.');
}

const hasPlaceholder = html.includes('{{name}}');
const hasGreeting = html.includes('Hi Participant,');
if (!hasPlaceholder && !hasGreeting) {
  throw new Error('No personalisation point was found in the HTML: neither {{name}} nor the original greeting "Hi Participant," is present, so names cannot be inserted. Sending stopped before anything was sent.');
}

const warnings = [];
const required = [
  'https://www.zenith2k26.tech/',
  'email-hero-logos.png',
  'email-identity.png',
  'email-footer-wordmark.png',
];
for (const needle of required) {
  if (!html.includes(needle)) warnings.push('Template no longer references: ' + needle);
}

return items.map((inputItem) => ({
  json: {
    ...inputItem.json,
    html,
    templateSource: source,
    templateMode: hasPlaceholder ? 'placeholder' : 'greeting',
    templateWarnings: warnings,
  },
  binary: inputItem.binary,
}));
"""
).replace("__DEFAULT_TEMPLATE__", json.dumps(TEMPLATE, ensure_ascii=False))

VALIDATE = r"""
// Reads every spreadsheet row, validates Name + Email, removes duplicate addresses
// (case-insensitive) and keeps the original names.
const rows = $input.all();
const totalRecords = rows.length;

const squash = (value) => String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
const keyOf = (key) => String(key).toLowerCase().replace(/[^a-z]/g, '');

const NAME_KEYS = ['name', 'fullname', 'participantname', 'studentname', 'displayname'];
const EMAIL_KEYS = ['email', 'emailaddress', 'emailid', 'mail', 'mailid'];

const pick = (data, candidates) => {
  for (const wanted of candidates) {
    for (const key of Object.keys(data)) {
      if (keyOf(key) === wanted) return data[key];
    }
  }
  for (const wanted of candidates) {
    for (const key of Object.keys(data)) {
      if (keyOf(key).includes(wanted)) return data[key];
    }
  }
  return undefined;
};

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const seen = new Set();
const recipients = [];
const invalid = [];
const duplicates = [];
let emptyRows = 0;

rows.forEach((row, index) => {
  const data = row.json || {};
  const excelRow = index + 2;
  const name = squash(pick(data, NAME_KEYS));
  const email = squash(pick(data, EMAIL_KEYS)).replace(/[<>\s]/g, '');

  if (!name && !email) {
    emptyRows += 1;
    return;
  }
  if (!name) {
    invalid.push({ excelRow, name: '(missing)', email, reason: 'Missing name' });
    return;
  }
  if (!email) {
    invalid.push({ excelRow, name, email: '(missing)', reason: 'Missing email address' });
    return;
  }
  if (!EMAIL_RE.test(email)) {
    invalid.push({ excelRow, name, email, reason: 'Invalid email address' });
    return;
  }

  const emailKey = email.toLowerCase();
  if (seen.has(emailKey)) {
    duplicates.push({ excelRow, name, email, reason: 'Duplicate email address (already queued)' });
    return;
  }
  seen.add(emailKey);
  recipients.push({ kind: 'recipient', name, email, emailKey, excelRow });
});

if (recipients.length === 0) {
  throw new Error('No valid recipients found. ' + totalRecords + ' row(s) read, ' + invalid.length + ' invalid, ' + duplicates.length + ' duplicate(s). Check that the sheet has Name and Email columns. Nothing was sent.');
}

const stats = {
  kind: 'stats',
  totalRecords,
  emptyRows,
  validRecipients: recipients.length,
  invalidSkipped: invalid.length,
  duplicateSkipped: duplicates.length,
  invalidDetails: invalid.slice(0, 300),
  duplicateDetails: duplicates.slice(0, 300),
};

// First item is the campaign statistics, the rest are the recipients.
return [[{ json: stats }, ...recipients.map((recipient) => ({ json: recipient }))]];
"""

LOG_INIT = r"""
const config = $('Campaign Settings').first().json;
const stats = $('Take Campaign Stats').first().json;
const recipients = $('Validate & Deduplicate').all().map((i) => i.json).filter((j) => j && j.kind === 'recipient');
const upload = $('Normalize Upload').first().json || {};
const templateInfo = $('Load Email Template').first().json || {};

// Read the existing log so a previous (interrupted) run is never lost.
let raw = '';
try {
  const buffer = await this.helpers.getBinaryDataBuffer(0, 'data');
  raw = buffer ? buffer.toString('utf8') : '';
} catch (error) {
  raw = '';
}

let log = { campaign: {}, rows: [] };
if (raw.trim()) {
  try {
    log = JSON.parse(raw);
  } catch (error) {
    throw new Error('The sending log at ' + config.logFile + ' is not valid JSON. Move that file aside (a new one will be created) or repair it, then run again. Nothing was sent.');
  }
}
if (!Array.isArray(log.rows)) log.rows = [];

const byKey = new Map();
log.rows.forEach((row) => byKey.set(String(row.emailKey || row.email || '').toLowerCase(), row));

let added = 0;
for (const recipient of recipients) {
  const existing = byKey.get(recipient.emailKey);
  if (existing) {
    if (!existing.name) existing.name = recipient.name;
    continue;
  }
  const fresh = {
    name: recipient.name,
    email: recipient.email,
    emailKey: recipient.emailKey,
    status: 'Pending',
    timestamp: '',
    messageId: '',
    errorMessage: '',
    attempts: 0,
    retryable: true,
  };
  log.rows.push(fresh);
  byKey.set(recipient.emailKey, fresh);
  added += 1;
}

log.campaign = {
  ...(log.campaign || {}),
  event: 'ZENITH\u201926 - The AI Voyage',
  sender: config.fromEmail,
  subject: config.subject,
  sourceFileName: upload.sourceFileName || '',
  templateUrl: templateInfo.templateSource || '',
  templateWarnings: templateInfo.templateWarnings || [],
  startedAt: (log.campaign && log.campaign.startedAt) || config.runStartedAt,
  lastRunAt: config.runStartedAt,
  totalRecords: stats.totalRecords,
  emptyRows: stats.emptyRows,
  validRecipients: stats.validRecipients,
  invalidSkipped: stats.invalidSkipped,
  duplicateSkipped: stats.duplicateSkipped,
  invalidDetails: stats.invalidDetails,
  duplicateDetails: stats.duplicateDetails,
  logFile: config.logFile,
};

const content = JSON.stringify(log, null, 2);
const binary = await this.helpers.prepareBinaryData(Buffer.from(content, 'utf8'), 'zenith26-sending-log.json', 'application/json');

return [{
  json: {
    logFile: config.logFile,
    rowsInLog: log.rows.length,
    newRowsAdded: added,
    validRecipients: stats.validRecipients,
    invalidSkipped: stats.invalidSkipped,
    duplicateSkipped: stats.duplicateSkipped,
  },
  binary: { data: binary },
}];
"""

PREVIEW = r"""
const config = $('Campaign Settings').first().json;
const templateInfo = $('Load Email Template').first().json || {};
const template = templateInfo.html;
const mode = templateInfo.templateMode;
const stats = $('Take Campaign Stats').first().json;

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

// Only the greeting changes: "Hi Participant," (or {{name}}) becomes "Hi <name>,".
const personalize = (name) => {
  const safeName = escapeHtml(name);
  if (mode === 'placeholder') return template.split('{{name}}').join(safeName);
  return template.replace('Hi Participant,', 'Hi ' + safeName + ',');
};

const recipients = $input.all()
  .map((i) => i.json)
  .filter((j) => j && j.kind === 'recipient');

const configuredLimit = Number(config.previewHtmlLimit) || 0;
const renderLimit = configuredLimit > 0 ? configuredLimit : (config.dryRun ? 0 : 3);

const summary = {
  totalRecords: stats.totalRecords,
  validRecipients: stats.validRecipients,
  invalidSkipped: stats.invalidSkipped,
  duplicateSkipped: stats.duplicateSkipped,
  sender: config.fromEmail,
  subject: config.subject,
  dryRun: config.dryRun,
  testEmail: config.testEmail,
};

return recipients.map((recipient, index) => {
  const render = renderLimit === 0 || index < renderLimit;
  const html = render ? personalize(recipient.name) : '';
  return {
    json: {
      name: recipient.name,
      email: recipient.email,
      emailKey: recipient.emailKey,
      excelRow: recipient.excelRow,
      greeting: 'Hi ' + recipient.name + ',',
      toEmail: recipient.email,
      fromEmail: config.fromEmail,
      subject: config.subject,
      html,
      htmlRendered: render,
      htmlLength: html.length,
      campaignSummary: summary,
    },
  };
});
"""

APPROVAL = r"""
// Reads the approval form and turns it into a single decision flag.
const data = $input.first().json || {};
const flat = {};
for (const [key, value] of Object.entries(data)) {
  flat[key.toLowerCase().replace(/[^a-z]/g, '')] = value;
}

let decision = '';
for (const key of Object.keys(flat)) {
  if (key.includes('decision') || key.includes('approv') || key.includes('confirm')) {
    decision = String(flat[key] === undefined || flat[key] === null ? '' : flat[key]);
    break;
  }
}

let reviewed = false;
for (const value of Object.values(flat)) {
  if (value === true || String(value).toLowerCase() === 'true') reviewed = true;
}

return [{
  json: {
    decision: decision.trim(),
    approved: decision.trim().toLowerCase() === 'approve' && reviewed,
    reviewedTestEmail: reviewed,
    rawApproval: data,
  },
}];
"""

FILTER_QUEUE = r"""
const config = $('Campaign Settings').first().json;

let log = { campaign: {}, rows: [] };
try {
  const buffer = await this.helpers.getBinaryDataBuffer(0, 'data');
  log = JSON.parse(buffer.toString('utf8'));
} catch (error) {
  throw new Error('The sending log at ' + config.logFile + ' could not be read, so already-sent recipients cannot be detected. Sending stopped to avoid duplicate emails. Check that the file/folder still exists and rerun.');
}
const rows = Array.isArray(log.rows) ? log.rows : [];
const byKey = new Map();
rows.forEach((row) => byKey.set(String(row.emailKey || row.email || '').toLowerCase(), row));

const recipients = $('Personalize Preview').all()
  .map((i) => i.json)
  .filter((j) => j && j.kind !== 'stats' && j.emailKey);

// Hourly / daily quota guard, measured from the persistent log so it survives restarts.
const now = Date.now();
const sentTimes = rows
  .filter((row) => String(row.status) === 'Sent' && row.timestamp)
  .map((row) => Date.parse(row.timestamp))
  .filter((t) => Number.isFinite(t));
const sentLastHour = sentTimes.filter((t) => t >= now - 3600 * 1000).length;
const sentLastDay = sentTimes.filter((t) => t >= now - 24 * 3600 * 1000).length;

const notes = [];
let allowance = recipients.length;
if (Number(config.maxPerHour) > 0) {
  const left = Math.max(0, Number(config.maxPerHour) - sentLastHour);
  allowance = Math.min(allowance, left);
  if (left < recipients.length) notes.push('Hourly limit: ' + sentLastHour + ' of ' + config.maxPerHour + ' already sent in the last hour, so only ' + left + ' email(s) are permitted in this run.');
}
if (Number(config.maxPerDay) > 0) {
  const left = Math.max(0, Number(config.maxPerDay) - sentLastDay);
  allowance = Math.min(allowance, left);
  if (left < recipients.length) notes.push('Daily limit: ' + sentLastDay + ' of ' + config.maxPerDay + ' already sent in the last 24 hours, so only ' + left + ' email(s) are permitted in this run.');
}

const queue = [];
let alreadySent = 0;
let permanentlyFailed = 0;
let retriesExhausted = 0;

for (const recipient of recipients) {
  const row = byKey.get(recipient.emailKey);
  const status = row ? String(row.status || 'Pending') : 'Pending';

  if (status === 'Sent') {
    alreadySent += 1;
    continue;
  }
  if (status === 'Skipped') {
    permanentlyFailed += 1;
    continue;
  }
  if (status === 'Failed') {
    if (row.retryable === false) {
      permanentlyFailed += 1;
      continue;
    }
    if (Number(row.attempts || 0) >= Number(config.maxRetries)) {
      retriesExhausted += 1;
      continue;
    }
  }
  if (queue.length >= allowance) continue;

  queue.push({
    json: {
      ...recipient,
      attemptNumber: Number((row && row.attempts) || 0) + 1,
      previousStatus: status,
      previousError: (row && row.errorMessage) || '',
    },
  });
}

const control = {
  queueEmpty: queue.length === 0,
  queued: queue.length,
  deferredByQuota: Math.max(0, recipients.length - alreadySent - permanentlyFailed - retriesExhausted - queue.length),
  alreadySent,
  permanentlyFailed,
  retriesExhausted,
  sentLastHour,
  sentLastDay,
  notes,
};

return [queue, [{ json: control }]];
"""

PERSONALIZE_ONE = r"""
const recipient = $json;
const templateInfo = $('Load Email Template').first().json || {};
const config = $('Campaign Settings').first().json;
const template = templateInfo.html;
const mode = templateInfo.templateMode;

const escapeHtml = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const safeName = escapeHtml(recipient.name);
const html = mode === 'placeholder'
  ? template.split('{{name}}').join(safeName)
  : template.replace('Hi Participant,', 'Hi ' + safeName + ',');

return {
  json: {
    ...recipient,
    greeting: 'Hi ' + recipient.name + ',',
    toEmail: recipient.email,
    fromEmail: config.fromEmail,
    subject: config.subject,
    html,
    htmlLength: html.length,
  },
};
"""

RESULT_SENT = r"""
const info = $json || {};
const paired = (($('Personalize Email').item || {}).json) || {};

return {
  json: {
    name: paired.name || '',
    email: paired.email || '',
    emailKey: paired.emailKey || '',
    sendStatus: 'Sent',
    messageId: info.messageId || '',
    providerResponse: info.response || '',
    errorMessage: '',
    attemptedAt: new Date().toISOString(),
  },
};
"""

RESULT_FAILED = r"""
const incoming = $json || {};
const paired = (($('Personalize Email').item || {}).json) || {};

const err = (incoming.error && typeof incoming.error === 'object') ? incoming.error : incoming;
const message = String(
  err.message
  || incoming.message
  || (typeof incoming.error === 'string' ? incoming.error : '')
  || 'Unknown SMTP error'
);

return {
  json: {
    name: paired.name || '',
    email: paired.email || '',
    emailKey: paired.emailKey || '',
    sendStatus: 'Failed',
    messageId: '',
    errorMessage: message,
    errorCode: String(err.code || incoming.code || ''),
    httpCode: String(err.httpCode || incoming.httpCode || ''),
    providerResponse: String(err.description || ''),
    attemptedAt: new Date().toISOString(),
  },
};
"""

LOG_MERGE = r"""
const config = $('Campaign Settings').first().json;
const results = $input.all().map((i) => i.json).filter((j) => j && j.sendStatus);

let log;
try {
  const buffer = await this.helpers.getBinaryDataBuffer(0, 'data');
  log = JSON.parse(buffer.toString('utf8'));
} catch (error) {
  throw new Error('The sending log at ' + config.logFile + ' could not be read after the send attempt, so the result cannot be recorded. Sending stopped to avoid duplicate emails. Check the log file, then resume.');
}
if (!Array.isArray(log.rows)) {
  throw new Error('The sending log at ' + config.logFile + ' has no "rows" array. Sending stopped to avoid duplicate emails.');
}

const AUTH_RE = /(535|534|530|5\.7\.8|authentication|auth failed|invalid login|username and password not accepted|credentials|not authorized)/i;
const QUOTA_RE = /(quota|daily limit|daily sending limit|limit exceeded|exceeded.*limit|too many messages|5\.4\.5|5\.7\.0|mailbox.*full|storage.*exceeded)/i;
const RATE_RE = /(rate limit|rate-limit|too many requests|throttl|\b429\b|\b421\b|\b450\b|\b451\b|\b452\b)/i;
const PERM_RE = /(no such user|user unknown|unknown user|mailbox not found|does not exist|recipient address rejected|5\.1\.1|5\.1\.3|5\.1\.6|5\.1\.10|invalid recipient)/i;

const byKey = new Map();
log.rows.forEach((row) => byKey.set(String(row.emailKey || row.email || '').toLowerCase(), row));

let halted = false;
let haltReason = '';
let rateLimited = false;

for (const result of results) {
  const key = String(result.emailKey || result.email || '').toLowerCase();
  const row = byKey.get(key);
  if (!row) continue;

  // A recipient the provider already accepted is never downgraded or rewritten.
  if (String(row.status) === 'Sent') continue;

  const attemptedAt = result.attemptedAt || new Date().toISOString();
  row.attempts = Number(row.attempts || 0) + 1;
  row.timestamp = attemptedAt;
  row.lastAttemptAt = attemptedAt;

  if (result.sendStatus === 'Sent') {
    row.status = 'Sent';
    row.messageId = result.messageId || '';
    row.errorMessage = '';
    row.errorClass = '';
    row.retryable = false;
    row.sentAt = attemptedAt;
    continue;
  }

  const message = String(result.errorMessage || '');
  row.status = 'Failed';
  row.messageId = '';
  row.errorMessage = message;
  row.errorCode = result.errorCode || '';
  row.httpCode = result.httpCode || '';

  if (PERM_RE.test(message)) {
    row.retryable = false;
    row.errorClass = 'permanent recipient/address error (not retried)';
  } else if (AUTH_RE.test(message)) {
    row.retryable = false;
    row.errorClass = 'authentication failure';
    halted = true;
    haltReason = 'the mail account rejected the login (' + message + ')';
  } else if (RATE_RE.test(message)) {
    // Checked before the quota rule on purpose: "rate limit exceeded" also contains "limit exceeded".
    row.retryable = true;
    row.errorClass = 'rate limited';
    rateLimited = true;
  } else if (QUOTA_RE.test(message)) {
    row.retryable = true;
    row.errorClass = 'quota / daily limit';
    halted = true;
    haltReason = 'the provider reports a quota or daily sending limit (' + message + ')';
  } else {
    row.retryable = true;
    row.errorClass = 'temporary SMTP/network error';
  }
}

log.campaign = log.campaign || {};
log.campaign.updatedAt = new Date().toISOString();
const sent = log.rows.filter((row) => row.status === 'Sent').length;
log.campaign.progress = { sent, total: log.rows.length };

const content = JSON.stringify(log, null, 2);
const binary = await this.helpers.prepareBinaryData(Buffer.from(content, 'utf8'), 'zenith26-sending-log.json', 'application/json');

return [{
  json: {
    halted,
    haltReason,
    rateLimited,
    pauseSeconds: rateLimited ? Number(config.cooldownSeconds) : Number(config.delaySeconds),
    processedNow: results.length,
    sentSoFar: sent,
    totalRows: log.rows.length,
  },
  binary: { data: binary },
}];
"""

HALT = r"""
const data = $input.first().json || {};
const reason = data.haltReason || 'the provider refused the connection';
throw new Error('ZENITH\'26 sending STOPPED: ' + reason + '. Emails the provider already accepted are marked Sent in the log; every remaining recipient stays Pending/Failed there. Fix the mailbox or quota problem, then run the form again with dry-run off to resume from the next unsent recipient. Nothing is resent to anyone already marked Sent.');
"""

SUMMARY = r"""
const config = $('Campaign Settings').first().json;
const buffer = await this.helpers.getBinaryDataBuffer(0, 'data');
const log = JSON.parse(buffer.toString('utf8'));
const rows = Array.isArray(log.rows) ? log.rows : [];
const campaign = log.campaign || {};

const count = (status) => rows.filter((row) => String(row.status) === status).length;
const attempted = rows.filter((row) => Number(row.attempts || 0) > 0).length;
const sent = count('Sent');
const failed = count('Failed');
const pending = count('Pending');
const skipped = count('Skipped');

const summary = {
  event: campaign.event || 'ZENITH\u201926 - The AI Voyage',
  sender: campaign.sender || config.fromEmail,
  subject: campaign.subject || config.subject,
  totalRecordsInExcel: campaign.totalRecords === undefined ? rows.length : campaign.totalRecords,
  validRecipients: campaign.validRecipients === undefined ? rows.length : campaign.validRecipients,
  invalidRecordsSkipped: campaign.invalidSkipped || 0,
  duplicateEmailsSkipped: campaign.duplicateSkipped || 0,
  totalEmailsAttempted: attempted,
  successfullyAccepted: sent,
  failed,
  pending,
  skipped,
  startTime: campaign.startedAt || '',
  completionTime: new Date().toISOString(),
  logFile: config.logFile,
  reportFile: config.reportFile,
  invalidDetails: campaign.invalidDetails || [],
  duplicateDetails: campaign.duplicateDetails || [],
};

const lines = [
  'ZENITH\u201926 BULK EMAIL - FINAL REPORT',
  '=====================================',
  'Sender: ' + summary.sender,
  'Subject: ' + summary.subject,
  '',
  'Total records in Excel: ' + summary.totalRecordsInExcel,
  'Valid recipients: ' + summary.validRecipients,
  'Invalid records skipped: ' + summary.invalidRecordsSkipped,
  'Duplicate email addresses skipped: ' + summary.duplicateEmailsSkipped,
  '',
  'Total emails attempted: ' + summary.totalEmailsAttempted,
  'Successfully accepted by provider: ' + summary.successfullyAccepted,
  'Failed: ' + summary.failed,
  'Pending: ' + summary.pending,
  'Marked skipped: ' + summary.skipped,
  '',
  'Start time: ' + summary.startTime,
  'Completion time: ' + summary.completionTime,
  '',
  'Serving log (JSON): ' + summary.logFile,
  'Excel report: ' + summary.reportFile,
];

const sheetRows = rows.map((row) => ({
  json: {
    Name: row.name || '',
    Email: row.email || '',
    Status: row.status || 'Pending',
    Timestamp: row.timestamp || '',
    'Message ID': row.messageId || '',
    'Error Message': row.errorMessage || '',
    Attempts: Number(row.attempts || 0),
    'Error Class': row.errorClass || '',
  },
}));

const summaryBinary = await this.helpers.prepareBinaryData(
  Buffer.from(JSON.stringify({ summary, rows }, null, 2), 'utf8'),
  'zenith26-final-report.json',
  'application/json',
);

return [
  sheetRows,
  [{
    json: { ...summary, text: lines.join('\n') },
    binary: { data: summaryBinary },
  }],
];
"""

FINAL_REPORT = r"""
const data = $json || {};
const config = $('Campaign Settings').first().json;
return [{
  json: {
    report: data.text || 'No report text was produced.',
    excelReport: config.reportFile,
    jsonReport: config.summaryFile,
    logFile: config.logFile,
  },
}];
"""

# --------------------------------------------------------------------------------------
# Nodes
# --------------------------------------------------------------------------------------

node("Upload & Run (Form)", "n8n-nodes-base.formTrigger", 2.2, {
    "formTitle": "ZENITH \u201926 - Bulk Email Campaign",
    "formDescription":
        "Upload the ZENITH'25 participant sheet (first row: Name, Email). "
        "A single test email is sent to the address you enter, then you approve the campaign in a second form. "
        "Dry run = true means nothing is sent to the participants.",
    "formFields": {"values": [
        {"fieldLabel": "Recipient Excel file", "fieldType": "file", "requiredField": True,
         "acceptFileTypes": ".xlsx", "multipleFiles": False},
        {"fieldLabel": "Test email address", "fieldType": "email", "requiredField": True,
         "placeholder": "you@your-organisation.edu"},
        {"fieldLabel": "Dry run (no bulk sending)", "fieldType": "dropdown", "requiredField": True,
         "fieldOptions": {"values": [{"option": "true"}, {"option": "false"}]}},
        {"fieldLabel": "Optional HTML template override", "fieldType": "file", "requiredField": False,
         "acceptFileTypes": ".html,.htm", "multipleFiles": False},
    ]},
    "options": {"path": "zenith26-bulk-email"},
}, [0, 300], webhookId=str(uuid.uuid5(uuid.NAMESPACE_URL, "zenith26:form-trigger")))

node("Campaign Settings", "n8n-nodes-base.code", 2,
     {"jsCode": SETTINGS, "mode": "runOnceForAllItems"}, [220, 300])

node("Normalize Upload", "n8n-nodes-base.code", 2,
     {"jsCode": NORMALIZE, "mode": "runOnceForAllItems"}, [440, 300])

node("Load Email Template", "n8n-nodes-base.code", 2,
     {"jsCode": LOAD_TEMPLATE, "mode": "runOnceForAllItems"}, [660, 300])

node("Extract Spreadsheet", "n8n-nodes-base.extractFromFile", 1.1,
     {"operation": "xlsx", "binaryPropertyName": "data", "options": {}}, [880, 300])

node("Validate & Deduplicate", "n8n-nodes-base.code", 2,
     {"jsCode": VALIDATE, "mode": "runOnceForAllItems"}, [1100, 300])

node("Take Campaign Stats", "n8n-nodes-base.limit", 1,
     {"maxItems": 1, "keep": "firstItems", "options": {}}, [1320, 660])

node("Log: Read Existing", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "read",
    "fileSelector": "={{ $('Campaign Settings').first().json.logFile }}",
    "options": {},
}, [1540, 660], onError="continueRegularOutput")

node("Log: Initialize Campaign", "n8n-nodes-base.code", 2,
     {"jsCode": LOG_INIT, "mode": "runOnceForAllItems"}, [1760, 660])

node("Log: Save Campaign Header", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "write",
    "fileName": "={{ $('Campaign Settings').first().json.logFile }}",
    "dataPropertyName": "data",
    "options": {},
}, [1980, 660])

node("Personalize Preview", "n8n-nodes-base.code", 2,
     {"jsCode": PREVIEW, "mode": "runOnceForAllItems"}, [1320, 300])

node("Limit to Test Recipient", "n8n-nodes-base.limit", 1,
     {"maxItems": 1, "keep": "firstItems", "options": {}}, [1540, 300])

node("Send Test Email?", "n8n-nodes-base.if", 2.2, {
    "conditions": {
        "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "strict", "version": 2},
        "conditions": [{
            "id": nid("Send Test Email?-cond"),
            "leftValue": "={{ $('Campaign Settings').first().json.testEmail }}",
            "rightValue": "",
            "operator": {"type": "string", "operation": "notEmpty", "singleValue": True},
        }],
        "combinator": "and",
    },
    "options": {},
}, [1760, 300])

node("Send Test Email", "n8n-nodes-base.emailSend", 2.1, {
    "fromEmail": "={{ $('Campaign Settings').first().json.fromEmail }}",
    "toEmail": "={{ $('Campaign Settings').first().json.testEmail }}",
    "subject": "={{ $json.subject }}",
    "emailFormat": "html",
    "html": "={{ $('Personalize Preview').first().json.html }}",
    "options": {"appendAttribution": False},
}, [1980, 140], retryOnFail=True, maxTries=2, waitBetweenTries=5000)

node("Dry Run?", "n8n-nodes-base.if", 2.2, {
    "conditions": {
        "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "strict", "version": 2},
        "conditions": [{
            "id": nid("Dry Run?-cond"),
            "leftValue": "={{ $('Campaign Settings').first().json.dryRun }}",
            "rightValue": "",
            "operator": {"type": "boolean", "operation": "true", "singleValue": True},
        }],
        "combinator": "and",
    },
    "options": {},
}, [2200, 380])

node("Dry Run Complete", "n8n-nodes-base.noOp", 1, {}, [2420, 220])

node("Manual Approval", "n8n-nodes-base.wait", 1.1, {
    "resume": "form",
    "formTitle": "ZENITH \u201926 - approve the bulk email campaign",
    "formDescription":
        "=Campaign ready to send.\n\n"
        "Excel rows read: {{ $('Take Campaign Stats').first().json.totalRecords }}\n"
        "Valid recipients: {{ $('Take Campaign Stats').first().json.validRecipients }}\n"
        "Duplicate emails removed: {{ $('Take Campaign Stats').first().json.duplicateSkipped }}\n"
        "Invalid rows skipped: {{ $('Take Campaign Stats').first().json.invalidSkipped }}\n\n"
        "Sender: {{ $('Campaign Settings').first().json.fromEmail }}\n"
        "Subject: {{ $('Campaign Settings').first().json.subject }}\n"
        "Test email reviewed at: {{ $('Campaign Settings').first().json.testEmail }}\n\n"
        "Approve to start sending one personalised email at a time. Reject to stop without sending.",
    "formFields": {"values": [
        {"fieldLabel": "Decision", "fieldType": "dropdown", "requiredField": True,
         "fieldOptions": {"values": [{"option": "Approve"}, {"option": "Reject"}]}},
        {"fieldLabel": "I reviewed the test email (greeting, images, links)", "fieldType": "checkbox",
         "requiredField": True},
    ]},
    "options": {},
}, [2420, 480],
     webhookId=str(uuid.uuid5(uuid.NAMESPACE_URL, "zenith26:approval")))

node("Approval Received", "n8n-nodes-base.code", 2,
     {"jsCode": APPROVAL, "mode": "runOnceForAllItems"}, [2640, 480])

node("Approved?", "n8n-nodes-base.if", 2.2, {
    "conditions": {
        "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "strict", "version": 2},
        "conditions": [{
            "id": nid("Approved?-cond"),
            "leftValue": "={{ $json.approved }}",
            "rightValue": "",
            "operator": {"type": "boolean", "operation": "true", "singleValue": True},
        }],
        "combinator": "and",
    },
    "options": {},
}, [2860, 480])

node("Campaign Rejected", "n8n-nodes-base.noOp", 1, {}, [3080, 620])

node("Log: Read for Queue", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "read",
    "fileSelector": "={{ $('Campaign Settings').first().json.logFile }}",
    "options": {},
}, [3080, 360])

node("Filter Send Queue", "n8n-nodes-base.code", 2,
     {"jsCode": FILTER_QUEUE, "mode": "runOnceForAllItems"}, [3300, 360])

node("Queue Empty?", "n8n-nodes-base.if", 2.2, {
    "conditions": {
        "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "strict", "version": 2},
        "conditions": [{
            "id": nid("Queue Empty?-cond"),
            "leftValue": "={{ $json.queueEmpty }}",
            "rightValue": "",
            "operator": {"type": "boolean", "operation": "true", "singleValue": True},
        }],
        "combinator": "and",
    },
    "options": {},
}, [3520, 440])

node("Loop Over Items", "n8n-nodes-base.splitInBatches", 3, {
    "batchSize": "={{ $('Campaign Settings').first().json.batchSize }}",
    "options": {"reset": False},
}, [3520, 300])

node("Personalize Email", "n8n-nodes-base.code", 2,
     {"jsCode": PERSONALIZE_ONE, "mode": "runOnceForEachItem"}, [3520, 640])

node("Send Email (SMTP)", "n8n-nodes-base.emailSend", 2.1, {
    "fromEmail": "={{ $json.fromEmail }}",
    "toEmail": "={{ $json.toEmail }}",
    "subject": "={{ $json.subject }}",
    "emailFormat": "html",
    "html": "={{ $json.html }}",
    "options": {"appendAttribution": False},
}, [3740, 640], retryOnFail=True, maxTries=2, waitBetweenTries=5000,
     onError="continueErrorOutput")

node("Result - Sent", "n8n-nodes-base.code", 2,
     {"jsCode": RESULT_SENT, "mode": "runOnceForEachItem"}, [3960, 540])

node("Result - Failed", "n8n-nodes-base.code", 2,
     {"jsCode": RESULT_FAILED, "mode": "runOnceForEachItem"}, [3960, 760])

node("Log: Read Before Update", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "read",
    "fileSelector": "={{ $('Campaign Settings').first().json.logFile }}",
    "options": {},
}, [4180, 640])

node("Log: Merge Result", "n8n-nodes-base.code", 2,
     {"jsCode": LOG_MERGE, "mode": "runOnceForAllItems"}, [4400, 640])

node("Log: Save After Update", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "write",
    "fileName": "={{ $('Campaign Settings').first().json.logFile }}",
    "dataPropertyName": "data",
    "options": {},
}, [4620, 640])

node("Stop Sending?", "n8n-nodes-base.if", 2.2, {
    "conditions": {
        "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "strict", "version": 2},
        "conditions": [{
            "id": nid("Stop Sending?-cond"),
            "leftValue": "={{ $json.halted }}",
            "rightValue": "",
            "operator": {"type": "boolean", "operation": "true", "singleValue": True},
        }],
        "combinator": "and",
    },
    "options": {},
}, [4840, 640])

node("Halt: Sending Stopped", "n8n-nodes-base.code", 2,
     {"jsCode": HALT, "mode": "runOnceForAllItems"}, [5060, 780])

node("Delay / Cooldown", "n8n-nodes-base.wait", 1.1, {
    "amount": "={{ $json.pauseSeconds }}",
    "unit": "seconds",
    "options": {},
}, [5060, 540], webhookId=str(uuid.uuid5(uuid.NAMESPACE_URL, "zenith26:delay")))

node("Log: Read Final", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "read",
    "fileSelector": "={{ $('Campaign Settings').first().json.logFile }}",
    "options": {},
}, [3740, 60])

node("Build Final Summary", "n8n-nodes-base.code", 2,
     {"jsCode": SUMMARY, "mode": "runOnceForAllItems"}, [3960, 60])

node("Export Log to XLSX", "n8n-nodes-base.spreadsheetFile", 2, {
    "operation": "toFile",
    "fileFormat": "xlsx",
    "binaryPropertyName": "data",
    "options": {"fileName": "zenith26-sending-log.xlsx", "sheetName": "Sending Log", "headerRow": True},
}, [4180, -20])

node("Save Report (XLSX)", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "write",
    "fileName": "={{ $('Campaign Settings').first().json.reportFile }}",
    "dataPropertyName": "data",
    "options": {},
}, [4400, -20])

node("Save Summary (JSON)", "n8n-nodes-base.readWriteFile", 1, {
    "operation": "write",
    "fileName": "={{ $('Campaign Settings').first().json.summaryFile }}",
    "dataPropertyName": "data",
    "options": {},
}, [4180, 160])

node("Final Report", "n8n-nodes-base.code", 2,
     {"jsCode": FINAL_REPORT, "mode": "runOnceForAllItems"}, [4400, 160])

# Sticky notes (documentation on the canvas)
node("Note: How this workflow runs", "n8n-nodes-base.stickyNote", 1, {
    "content":
        "## ZENITH'26 - bulk personalised email\n\n"
        "1. Upload the participants .xlsx (columns **Name**, **Email**) in the form.\n"
        "2. The sheet is validated and de-duplicated, and every recipient is written to the persistent log as *Pending*.\n"
        "3. Personalised HTML is generated from your template (only the greeting changes).\n"
        "4. One **test email** is sent to the address you entered.\n"
        "5. You approve the campaign in the approval form - nothing is sent before that.\n"
        "6. Emails go out one at a time with a delay; the log is rewritten after every attempt.\n\n"
        "Dry run is ON unless you pick **false** in the form.",
    "height": 300, "width": 720, "color": 4,
}, [-40, -120])

node("Note: Configure before first run", "n8n-nodes-base.stickyNote", 1, {
    "content":
        "## Before the first run\n\n"
        "**Campaign Settings** node:\n"
        "- `fromEmail` = the organization's official address (required)\n"
        "- `dataDir` = existing folder for the log + report\n"
        "- `delaySeconds`, `batchSize`, `maxRetries`\n"
        "- `maxPerHour` / `maxPerDay` = provider limits (0 = no cap)\n\n"
        "Attach the **same SMTP / Microsoft 365 / Google Workspace credential** to\n"
        "*Send Test Email* and *Send Email (SMTP)*. No password is stored in this file.",
    "height": 260, "width": 420, "color": 5,
}, [2140, 800])

node("Note: Resume and stop behaviour", "n8n-nodes-base.stickyNote", 1, {
    "content":
        "## Resume after an interruption\n\n"
        "Run the form again with the same spreadsheet and dry run = false, then approve.\n"
        "Recipients already marked **Sent** in the log are skipped, **Pending** and retryable\n"
        "**Failed** rows continue, and invalid addresses are never retried.\n\n"
        "Sending stops by itself on authentication failure or a quota/daily-limit answer\n"
        "(*Halt: Sending Stopped*), and pauses for the cooldown on a rate limit.",
    "height": 200, "width": 640, "color": 3,
}, [4680, 860])

node("Note: Log file", "n8n-nodes-base.stickyNote", 1, {
    "content":
        "## Persistent log\n\n"
        "`zenith26-sending-log.json` in `dataDir` holds the campaign summary and one row per\n"
        "recipient (Name, Email, Status, Timestamp, Message ID, Error Message, Attempts).\n"
        "It is rewritten after **every** attempt, so a crash never loses progress.\n\n"
        "Keep the file to resume a campaign. Move it aside to start a completely fresh campaign.",
    "height": 200, "width": 520, "color": 6,
}, [1540, 800])

# --------------------------------------------------------------------------------------
# Connections
# --------------------------------------------------------------------------------------

connections = {
    "Upload & Run (Form)": {"main": [[{"node": "Campaign Settings", "type": "main", "index": 0}]]},
    "Campaign Settings": {"main": [[{"node": "Normalize Upload", "type": "main", "index": 0}]]},
    "Normalize Upload": {"main": [[{"node": "Load Email Template", "type": "main", "index": 0}]]},
    "Load Email Template": {"main": [[{"node": "Extract Spreadsheet", "type": "main", "index": 0}]]},
    "Extract Spreadsheet": {"main": [[{"node": "Validate & Deduplicate", "type": "main", "index": 0}]]},
    "Validate & Deduplicate": {"main": [[
        {"node": "Take Campaign Stats", "type": "main", "index": 0},
        {"node": "Personalize Preview", "type": "main", "index": 0},
    ]]},
    "Take Campaign Stats": {"main": [[{"node": "Log: Read Existing", "type": "main", "index": 0}]]},
    "Log: Read Existing": {"main": [[{"node": "Log: Initialize Campaign", "type": "main", "index": 0}]]},
    "Log: Initialize Campaign": {"main": [[{"node": "Log: Save Campaign Header", "type": "main", "index": 0}]]},
    "Personalize Preview": {"main": [[{"node": "Limit to Test Recipient", "type": "main", "index": 0}]]},
    "Limit to Test Recipient": {"main": [[{"node": "Send Test Email?", "type": "main", "index": 0}]]},
    "Send Test Email?": {"main": [
        [{"node": "Send Test Email", "type": "main", "index": 0}],
        [{"node": "Dry Run?", "type": "main", "index": 0}],
    ]},
    "Send Test Email": {"main": [[{"node": "Dry Run?", "type": "main", "index": 0}]]},
    "Dry Run?": {"main": [
        [{"node": "Dry Run Complete", "type": "main", "index": 0}],
        [{"node": "Manual Approval", "type": "main", "index": 0}],
    ]},
    "Manual Approval": {"main": [[{"node": "Approval Received", "type": "main", "index": 0}]]},
    "Approval Received": {"main": [[{"node": "Approved?", "type": "main", "index": 0}]]},
    "Approved?": {"main": [
        [{"node": "Log: Read for Queue", "type": "main", "index": 0}],
        [{"node": "Campaign Rejected", "type": "main", "index": 0}],
    ]},
    "Log: Read for Queue": {"main": [[{"node": "Filter Send Queue", "type": "main", "index": 0}]]},
    "Filter Send Queue": {"main": [
        [{"node": "Loop Over Items", "type": "main", "index": 0}],
        [{"node": "Queue Empty?", "type": "main", "index": 0}],
    ]},
    "Queue Empty?": {"main": [
        [{"node": "Log: Read Final", "type": "main", "index": 0}],
        [],
    ]},
    "Loop Over Items": {"main": [
        [{"node": "Log: Read Final", "type": "main", "index": 0}],
        [{"node": "Personalize Email", "type": "main", "index": 0}],
    ]},
    "Personalize Email": {"main": [[{"node": "Send Email (SMTP)", "type": "main", "index": 0}]]},
    "Send Email (SMTP)": {"main": [
        [{"node": "Result - Sent", "type": "main", "index": 0}],
        [{"node": "Result - Failed", "type": "main", "index": 0}],
    ]},
    "Result - Sent": {"main": [[{"node": "Log: Read Before Update", "type": "main", "index": 0}]]},
    "Result - Failed": {"main": [[{"node": "Log: Read Before Update", "type": "main", "index": 0}]]},
    "Log: Read Before Update": {"main": [[{"node": "Log: Merge Result", "type": "main", "index": 0}]]},
    "Log: Merge Result": {"main": [[{"node": "Log: Save After Update", "type": "main", "index": 0}]]},
    "Log: Save After Update": {"main": [[{"node": "Stop Sending?", "type": "main", "index": 0}]]},
    "Stop Sending?": {"main": [
        [{"node": "Halt: Sending Stopped", "type": "main", "index": 0}],
        [{"node": "Delay / Cooldown", "type": "main", "index": 0}],
    ]},
    "Delay / Cooldown": {"main": [[{"node": "Loop Over Items", "type": "main", "index": 0}]]},
    "Log: Read Final": {"main": [[{"node": "Build Final Summary", "type": "main", "index": 0}]]},
    "Build Final Summary": {"main": [
        [{"node": "Export Log to XLSX", "type": "main", "index": 0}],
        [{"node": "Save Summary (JSON)", "type": "main", "index": 0}],
    ]},
    "Export Log to XLSX": {"main": [[{"node": "Save Report (XLSX)", "type": "main", "index": 0}]]},
    "Save Summary (JSON)": {"main": [[{"node": "Final Report", "type": "main", "index": 0}]]},
}

workflow = {
    "name": "ZENITH'26 - Bulk Personalized Email (approved, resumable)",
    "nodes": nodes,
    "connections": connections,
    "active": False,
    "settings": {"executionOrder": "v1", "saveManualExecutions": True,
                 "saveDataSuccessExecution": "all", "saveDataErrorExecution": "all"},
    "pinData": {},
    "versionId": str(uuid.uuid5(uuid.NAMESPACE_URL, "zenith26:version")),
    "meta": {"instanceId": ""},
    "tags": [],
}

OUT.write_text(json.dumps(workflow, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
print("wrote", OUT, len(nodes), "nodes")
