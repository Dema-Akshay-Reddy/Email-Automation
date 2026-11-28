'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

/** Minimal .env reader: KEY=VALUE lines, # comments, optional quotes. */
function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const fileEnv = readEnvFile(path.join(ROOT, '.env'));

function read(key, fallback) {
  const value = process.env[key] !== undefined ? process.env[key] : fileEnv[key];
  return value === undefined ? fallback : String(value);
}

function number(key, fallback) {
  const raw = read(key, '').trim();
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

function boolean(key, fallback) {
  const value = read(key, '').toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

/** The template last uploaded in the browser wins over the bundled one. */
function resolveActiveTemplate(fallback, pointerFile) {
  try {
    const state = JSON.parse(fs.readFileSync(pointerFile, 'utf8'));
    if (state && state.path && fs.existsSync(state.path)) return state.path;
  } catch (error) {
    /* no template uploaded yet */
  }
  return fallback;
}

function getConfig() {
  const dataDir = path.resolve(ROOT, read('DATA_DIR', 'data'));
  fs.mkdirSync(path.join(dataDir, 'preview'), { recursive: true });

  const defaultTemplateFile = path.join(ROOT, 'ZENITH26_Email_Template.html');
  const templateDir = path.join(dataDir, 'templates');
  const templatePointer = path.join(dataDir, 'active-template.json');

  const smtpUser = read('SMTP_USER', '');
  const smtpHost = read('SMTP_HOST', '');
  const smtpPass = read('SMTP_PASS', '');

  return {
    root: ROOT,
    dataDir,
    previewDir: path.join(dataDir, 'preview'),
    campaignFile: path.join(dataDir, 'campaign.json'),
    archiveDir: path.join(dataDir, 'archive'),
    reportXlsx: path.join(dataDir, 'zenith26-sending-log.xlsx'),
    reportJson: path.join(dataDir, 'zenith26-final-report.json'),
    defaultTemplateFile,
    templateDir,
    templatePointer,
    templateFile: resolveActiveTemplate(defaultTemplateFile, templatePointer),

    port: number('PORT', 4321),
    host: '127.0.0.1',

    smtp: {
      host: smtpHost,
      port: number('SMTP_PORT', 587),
      secure: boolean('SMTP_SECURE', false),
      user: smtpUser,
      pass: smtpPass,
      requireTLS: boolean('SMTP_REQUIRE_TLS', false),
    },
    // Sending needs the server *and* a login; a host alone would only produce auth failures.
    smtpConfigured: Boolean(smtpHost && smtpUser && smtpPass),

    fromEmail: read('FROM_EMAIL', smtpUser),
    fromName: read('FROM_NAME', 'Team SCOPE'),
    subject: read('SUBJECT', 'Important updates for ZENITH 2K26 participants'),

    delaySeconds: number('DELAY_SECONDS', 3),
    batchSize: Math.max(1, number('BATCH_SIZE', 50)),
    batchPauseSeconds: number('BATCH_PAUSE_SECONDS', 60),
    maxPerHour: number('MAX_PER_HOUR', 0),
    maxPerDay: number('MAX_PER_DAY', 0),
    maxRetries: Math.max(1, number('MAX_RETRIES', 3)),
    cooldownSeconds: number('COOLDOWN_SECONDS', 300),
    immediateRetries: Math.max(0, number('IMMEDIATE_RETRIES', 2)),
    connectTimeoutMs: number('SMTP_TIMEOUT_SECONDS', 20) * 1000,
  };
}

module.exports = { getConfig, ROOT };
