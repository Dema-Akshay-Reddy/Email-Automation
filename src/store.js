'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (error) {
    /* Atomics.wait may be unavailable; the retry loop still works without it */
  }
}

/**
 * The campaign file is the single source of truth for what has been sent.
 * It is rewritten atomically (temp file + rename) after every attempt, so a crash
 * or power cut can only lose the attempt that was in flight, never the history.
 */
class Store {
  constructor(config) {
    this.config = config;
  }

  load() {
    const file = this.config.campaignFile;
    if (!fs.existsSync(file)) return null;
    let campaign;
    try {
      campaign = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(
        'The campaign log at ' + file + ' is not valid JSON. Move it aside to start a new campaign; nothing has been sent.'
      );
    }
    if (!Array.isArray(campaign.rows)) campaign.rows = [];
    if (!campaign.run) campaign.run = { state: 'idle' };
    return campaign;
  }

  save(campaign) {
    campaign.updatedAt = new Date().toISOString();
    const file = this.config.campaignFile;
    const tmp = file + '.' + process.pid + '.tmp';
    const data = JSON.stringify(campaign, null, 2);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, data, 'utf8');

    // Windows refuses a rename over a file that another handle is reading
    // (antivirus, an editor, a concurrent status poll). Retry briefly.
    let lastError = null;
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        return;
      } catch (error) {
        lastError = error;
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) break;
        sleepSync(20 * (attempt + 1));
      }
    }

    // Last resort: overwrite in place so the result is never lost.
    try {
      fs.writeFileSync(file, data, 'utf8');
      try { fs.unlinkSync(tmp); } catch (error) { /* ignore */ }
      return;
    } catch (error) {
      throw new Error(
        'Could not write the sending log at ' + file + ': ' + (lastError || error).message
      );
    }
  }

  archive(campaign) {
    fs.mkdirSync(this.config.archiveDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(this.config.archiveDir, stamp + '-campaign.json');
    fs.writeFileSync(target, JSON.stringify(campaign, null, 2), 'utf8');
    if (fs.existsSync(this.config.campaignFile)) fs.unlinkSync(this.config.campaignFile);
    return target;
  }

  /**
   * Creates the campaign from a fresh upload, or continues an existing one.
   * Existing rows keep their status (Sent/Failed/attempts) so nothing is resent;
   * rows from earlier uploads that are not in this sheet are kept for history
   * but marked inactive, so they are not sent now.
   */
  init({ sourceFile, sheetName, mode, template, list, config, fresh, testEmail }) {
    const previous = this.load();
    // Always keep a snapshot of the previous state before this upload rewrites it.
    if (previous) this.archive({ ...previous, archivedReason: 'snapshot taken before a new upload' });
    const existing = fresh ? null : previous;

    const now = new Date().toISOString();
    const campaign = existing || {
      id: crypto.randomUUID(),
      createdAt: now,
      rows: [],
      run: { state: 'idle' },
      approvedAt: null,
    };

    const byKey = new Map(campaign.rows.map((row) => [row.emailKey, row]));
    for (const row of campaign.rows) row.active = false;

    let added = 0;
    let reactivated = 0;
    for (const entry of list.valid) {
      const row = byKey.get(entry.emailKey);
      if (row) {
        row.name = entry.name || row.name;
        row.email = entry.email;
        row.excelRow = entry.excelRow;
        row.active = true;
        reactivated += 1;
        continue;
      }
      campaign.rows.push({
        name: entry.name,
        email: entry.email,
        emailKey: entry.emailKey,
        excelRow: entry.excelRow,
        status: 'Pending',
        timestamp: '',
        messageId: '',
        errorMessage: '',
        attempts: 0,
        retryable: true,
        errorClass: '',
        active: true,
      });
      added += 1;
    }

    Object.assign(campaign, {
      sourceFile,
      sheetName,
      mode,
      subject: config.subject,
      sender: config.fromEmail,
      fromName: config.fromName,
      counts: list.counts,
      invalid: list.invalid,
      duplicates: list.duplicates,
      template: {
        path: template.source,
        length: template.length,
        mode: template.mode,
        warnings: template.warnings,
      },
      lastUploadAt: now,
      approvedAt: null,
      testEmail: String(testEmail || '').trim(),
    });
    campaign.run = { state: 'idle', startedAt: null, finishedAt: null, haltReason: '', lastError: '' };

    this.save(campaign);
    return { campaign, added, reactivated };
  }

  /** Eligibility for the next send, honouring retry limits and never resending Sent. */
  static isSendable(row, maxRetries) {
    if (!row.active) return false;
    if (row.status === 'Sent') return false;
    if (row.status === 'Skipped') return false;
    if (row.status === 'Failed') {
      if (row.retryable === false) return false;
      return Number(row.attempts || 0) < maxRetries;
    }
    return true;
  }

  static nextSendable(campaign, maxRetries) {
    return campaign.rows.find((row) => Store.isSendable(row, maxRetries)) || null;
  }

  static tally(campaign) {
    const tally = { total: 0, sent: 0, failed: 0, pending: 0, skipped: 0, attempted: 0 };
    for (const row of campaign.rows) {
      if (!row.active) continue;
      tally.total += 1;
      if (Number(row.attempts || 0) > 0) tally.attempted += 1;
      if (row.status === 'Sent') tally.sent += 1;
      else if (row.status === 'Failed') tally.failed += 1;
      else if (row.status === 'Skipped') tally.skipped += 1;
      else tally.pending += 1;
    }
    return tally;
  }
}

module.exports = { Store };
