'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const nodemailer = require('nodemailer');

const AUTH_RE = /(535|534|530|5\.7\.8|authentication|auth failed|invalid login|username and password not accepted|credentials|not authorized|EAUTH)/i;
const QUOTA_RE = /(quota|daily limit|daily sending limit|limit exceeded|exceeded.*limit|too many messages|5\.4\.5|5\.7\.0|mailbox.*full|storage.*exceeded)/i;
const RATE_RE = /(rate limit|rate-limit|too many requests|throttl|\b421\b|\b429\b|\b450\b|\b451\b|\b452\b)/i;
const PERM_RE = /(no such user|user unknown|unknown user|mailbox not found|does not exist|recipient address rejected|5\.1\.1|5\.1\.3|5\.1\.6|5\.1\.10|invalid recipient)/i;

/**
 * Turns a provider/network error into the buckets the sender needs:
 * permanent (never retry), auth/quota (stop the campaign), rate limited (cool down),
 * temporary (retry later).
 */
function classify(error) {
  const message = String(
    (error && (error.response || error.message)) ||
      (typeof error === 'string' ? error : '') ||
      'Unknown SMTP error'
  ).trim();
  const code = String((error && error.code) || '');
  const responseCode = String((error && error.responseCode) || '');
  const haystack = [message, code, responseCode].join(' ');

  if (PERM_RE.test(haystack)) {
    return { errorClass: 'permanent recipient/address error', retryable: false, fatal: false, rateLimited: false, message };
  }
  if (AUTH_RE.test(haystack)) {
    return { errorClass: 'authentication failure', retryable: false, fatal: true, rateLimited: false, message };
  }
  if (RATE_RE.test(haystack)) {
    return { errorClass: 'rate limited', retryable: true, fatal: false, rateLimited: true, message };
  }
  if (QUOTA_RE.test(haystack)) {
    return { errorClass: 'quota / daily limit', retryable: true, fatal: true, rateLimited: false, message };
  }
  return { errorClass: 'temporary SMTP/network error', retryable: true, fatal: false, rateLimited: false, message };
}

function createTransport(config) {
  if (!config.smtpConfigured) return null;
  const options = {
    host: config.smtp.host,
    port: config.smtp.port,
    secure: config.smtp.secure,
    requireTLS: config.smtp.requireTLS,
    connectionTimeout: config.connectTimeoutMs,
    greetingTimeout: config.connectTimeoutMs,
    socketTimeout: 60000,
  };
  if (config.smtp.user) {
    options.auth = { user: config.smtp.user, pass: config.smtp.pass };
  }
  return nodemailer.createTransport(options);
}

function fromHeader(config) {
  // Without SMTP credentials there is no real sender yet; keep the header valid
  // so a saved .eml still opens cleanly in a mail client.
  const address = config.fromEmail || 'zenith26-preview@localhost';
  return (config.fromName ? '"' + config.fromName.replace(/"/g, '') + '" ' : '') + '<' + address + '>';
}

/** Sends one email through the organization's SMTP account. */
async function sendOne(config, transport, { to, subject, html }) {
  const info = await transport.sendMail({
    from: fromHeader(config),
    to,
    subject,
    html,
    // No cc, no bcc, no attachments: every recipient gets their own message.
    headers: { 'X-Campaign': 'ZENITH26' },
  });
  return {
    messageId: info.messageId || '',
    response: info.response || '',
    accepted: info.accepted || [],
    rejected: info.rejected || [],
  };
}

function encodeHeader(value) {
  // RFC 2047 for the curly quotes in the subject.
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(value)) return value;
  return '=?UTF-8?B?' + Buffer.from(value, 'utf8').toString('base64') + '?=';
}

/**
 * Writes a .eml file instead of sending, so a dry run needs no mailbox at all.
 * Open it in any mail client to check the rendered email.
 */
function writeEml(config, { to, subject, html, filePath }) {
  const boundaryId = crypto.randomUUID();
  const lines = [
    'From: ' + fromHeader(config),
    'To: ' + to,
    'Subject: ' + encodeHeader(subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + boundaryId + '@zenith26.local>',
    'MIME-Version: 1.0',
    'X-Campaign: ZENITH26',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
  ];
  const body = Buffer.from(html, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
  const content = lines.join('\r\n') + '\r\n' + body + '\r\n';
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

async function verifyTransport(transport) {
  if (!transport) return { ok: false, message: 'SMTP is not configured yet (SMTP_HOST is empty in .env).' };
  try {
    await transport.verify();
    return { ok: true, message: 'SMTP connection accepted.' };
  } catch (error) {
    const info = classify(error);
    return { ok: false, message: info.errorClass + ': ' + info.message };
  }
}

module.exports = { classify, createTransport, sendOne, writeEml, verifyTransport, fromHeader };
