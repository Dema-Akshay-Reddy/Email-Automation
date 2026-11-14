'use strict';

const path = require('path');
const { Store } = require('./store');
const { writeReports } = require('./report');
const { loadTemplate, renderEmail } = require('./template');
const { createTransport, sendOne, writeEml, classify } = require('./mailer');

/**
 * Sends one email at a time, saves the log after every attempt, and stops on
 * problems that no amount of retrying will fix.
 */
class Runner {
  constructor(config, store) {
    this.config = config;
    this.store = store;
    this.state = 'idle';
    this.stopRequested = false;
    this.campaign = null;
    this.template = null;
    this.progress = { sentThisRun: 0, failedThisRun: 0, currentEmail: '', lastError: '', waitSeconds: 0, note: '' };
    this.startedAt = null;
    this.finishedAt = null;
    this.haltReason = '';
    this.lastWriteError = '';
  }

  isBusy() {
    return this.state === 'running';
  }

  snapshot() {
    return {
      state: this.state,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      haltReason: this.haltReason,
      progress: { ...this.progress },
    };
  }

  sleep(ms) {
    return new Promise((resolve) => {
      const started = Date.now();
      const tick = () => {
        if (this.stopRequested || Date.now() - started >= ms) return resolve();
        setTimeout(tick, Math.min(500, ms - (Date.now() - started)));
      };
      tick();
    });
  }

  allowanceLeft() {
    const cfg = this.config;
    const now = Date.now();
    const stamps = this.campaign.rows
      .filter((row) => row.status === 'Sent' && row.timestamp)
      .map((row) => Date.parse(row.timestamp))
      .filter((value) => Number.isFinite(value));
    const lastHour = stamps.filter((value) => value >= now - 3600 * 1000).length;
    const lastDay = stamps.filter((value) => value >= now - 24 * 3600 * 1000).length;

    if (cfg.maxPerHour > 0 && lastHour >= cfg.maxPerHour) {
      return { limited: true, reason: lastHour + ' of ' + cfg.maxPerHour + ' emails already sent in the last hour' };
    }
    if (cfg.maxPerDay > 0 && lastDay >= cfg.maxPerDay) {
      return { limited: true, reason: lastDay + ' of ' + cfg.maxPerDay + ' emails already sent in the last 24 hours' };
    }
    return { limited: false };
  }

  async start() {
    if (this.state === 'running') throw new Error('Sending is already running.');
    const campaign = this.store.load();
    if (!campaign) throw new Error('Upload a participant list first.');
    if (campaign.mode !== 'live') {
      throw new Error('This list was uploaded in dry-run mode, so sending is disabled. Upload it again with dry run turned off, check the test email, then approve.');
    }
    if (!this.config.smtpConfigured) {
      throw new Error('SMTP is not configured. Fill in SMTP_HOST (and SMTP_USER / SMTP_PASS) in .env, then restart the app.');
    }
    if (!this.config.fromEmail) {
      throw new Error('Set FROM_EMAIL (the organization\'s official address) in .env, then restart the app.');
    }

    this.template = loadTemplate(this.config.templateFile);
    this.campaign = campaign;
    this.stopRequested = false;
    this.state = 'running';
    this.startedAt = new Date().toISOString();
    this.finishedAt = null;
    this.haltReason = '';
    this.progress = { sentThisRun: 0, failedThisRun: 0, currentEmail: '', lastError: '', waitSeconds: 0, note: '' };

    campaign.run = { state: 'running', startedAt: this.startedAt, finishedAt: null, haltReason: '', lastError: '' };
    campaign.approvedAt = new Date().toISOString();
    this.store.save(campaign);

    this.loop().catch((error) => this.halt('Unexpected error: ' + error.message));
  }

  stop() {
    if (!this.isBusy()) return false;
    this.stopRequested = true;
    this.progress.note = 'Stopping after the current email…';
    return true;
  }

  finishState(state, reason) {
    this.state = state;
    this.finishedAt = new Date().toISOString();
    this.haltReason = reason || '';
    if (this.campaign) {
      this.campaign.run = {
        state,
        startedAt: this.startedAt,
        finishedAt: this.finishedAt,
        haltReason: reason || '',
        lastError: this.progress.lastError || '',
      };
      this.store.save(this.campaign);
    }
  }

  halt(reason) {
    this.progress.lastError = reason;
    this.finishState('halted', reason);
  }

  async loop() {
    const cfg = this.config;
    const transport = createTransport(cfg);
    let sentInRun = 0;

    while (!this.stopRequested) {
      const allowance = this.allowanceLeft();
      if (allowance.limited) {
        this.finishState('paused', 'Paused by your hourly/daily limit: ' + allowance.reason + '. Approve again later to continue.');
        return;
      }

      const row = Store.nextSendable(this.campaign, cfg.maxRetries);
      if (!row) {
        this.finishState('done', '');
        try {
          await writeReports(this.campaign, cfg);
        } catch (error) {
          this.progress.note = 'The campaign finished but the report could not be written: ' + error.message;
        }
        return;
      }

      if (sentInRun > 0 && cfg.batchSize > 0 && sentInRun % cfg.batchSize === 0) {
        this.progress.note = 'Batch of ' + cfg.batchSize + ' done — pausing ' + cfg.batchPauseSeconds + 's before the next batch.';
        await this.sleep(cfg.batchPauseSeconds * 1000);
        if (this.stopRequested) break;
      }

      const outcome = await this.sendRow(row, transport);
      if (outcome.sent) sentInRun += 1;

      if (outcome.halt) {
        this.finishState('halted', outcome.reason);
        return;
      }
      if (outcome.cooldown) {
        this.progress.note = 'Provider asked us to slow down — cooling down for ' + cfg.cooldownSeconds + 's.';
        await this.sleep(cfg.cooldownSeconds * 1000);
      } else {
        this.progress.note = '';
        await this.sleep(cfg.delaySeconds * 1000);
      }
    }

    if (this.stopRequested) {
      this.finishState('paused', 'Stopped manually. Approve again to continue from the next unsent recipient.');
    }
  }

  async sendRow(row, transport) {
    const cfg = this.config;
    this.progress.currentEmail = row.email;

    const { html } = renderEmail(this.template, row.name);
    let attempt = 0;
    const maxImmediate = cfg.immediateRetries;

    for (;;) {
      attempt += 1;
      row.attempts = Number(row.attempts || 0) + 1;
      row.lastAttemptAt = new Date().toISOString();
      row.status = 'Sending';
      if (!this.persist()) {
        row.status = 'Pending';
        return {
          halt: true,
          reason: 'The sending log could not be written before sending (' + this.lastWriteError + '), so nothing was sent. Free the file and approve again.',
        };
      }

      let sent = null;
      let sendError = null;
      try {
        sent = await sendOne(cfg, transport, { to: row.email, subject: cfg.subject, html });
      } catch (error) {
        sendError = error;
      }

      if (sent) {
        // Delivery succeeded. This row is final now: a log-write problem must never
        // turn an accepted email into a retry.
        row.status = 'Sent';
        row.timestamp = new Date().toISOString();
        row.sentAt = row.timestamp;
        row.messageId = sent.messageId || '';
        row.errorMessage = '';
        row.errorClass = '';
        row.retryable = false;
        this.progress.sentThisRun += 1;
        if (!this.persist()) {
          return {
            halt: true,
            reason:
              'The provider accepted the email to ' + row.email + ' but the log could not be written (' +
              this.lastWriteError + '). Sending stopped so that message is never sent twice; free the file and approve again.',
          };
        }
        return { sent: true };
      }

      const info = classify(sendError);
      const attemptsLeft = Number(row.attempts || 0) < cfg.maxRetries;
      const transient = !info.fatal && info.retryable && !info.rateLimited;

      if (transient && attemptsLeft && attempt <= maxImmediate) {
        row.errorMessage = info.message;
        row.errorClass = info.errorClass + ' (retrying)';
        this.persist();
        this.progress.lastError = info.message;
        await this.sleep(Math.min(15000, 3000 * attempt));
        continue;
      }

      row.status = 'Failed';
      row.timestamp = new Date().toISOString();
      row.messageId = '';
      row.errorMessage = info.message;
      row.errorClass = info.errorClass;
      row.retryable = info.retryable;
      this.persist();
      this.progress.failedThisRun += 1;
      this.progress.lastError = info.message;

      if (info.fatal) {
        return {
          halt: true,
          reason:
            (info.errorClass === 'authentication failure'
              ? 'The mail account rejected the login. '
              : 'The provider reports a quota or daily sending limit. ') +
            info.message +
            ' Nothing more was sent; fix the mailbox and approve again to resume.',
        };
      }
      return { cooldown: info.rateLimited };
    }
  }

  /** Saves the log; returns false instead of throwing so callers can decide what to do. */
  persist() {
    try {
      this.store.save(this.campaign);
      this.lastWriteError = '';
      return true;
    } catch (error) {
      this.lastWriteError = error.message;
      return false;
    }
  }

  /** Writes the .eml preview used when no mailbox is configured. */
  writePreview(campaign, to, name) {
    const template = loadTemplate(this.config.templateFile);
    const { html } = renderEmail(template, name);
    const safe = to.replace(/[^a-z0-9.@_-]/gi, '_');
    const file = path.join(this.config.previewDir, Date.now() + '-' + safe + '.eml');
    writeEml(this.config, { to, subject: this.config.subject, html, filePath: file });
    return file;
  }
}

/** Rows left mid-send by a crash cannot be trusted either way; flag them, never resend silently. */
function reconcileInterrupted(store, config) {
  const campaign = store.load();
  if (!campaign) return null;
  let changed = false;
  for (const row of campaign.rows) {
    if (row.status === 'Sending') {
      row.status = 'Failed';
      row.retryable = false;
      row.errorClass = 'interrupted (delivery unknown)';
      row.errorMessage =
        'The app stopped while this email was being sent, so delivery is unknown. It will not be resent automatically — check the mailbox/logs and send it manually if needed.';
      changed = true;
    }
  }
  if (campaign.run && campaign.run.state === 'running') {
    campaign.run.state = 'paused';
    campaign.run.haltReason = 'The app was closed while sending. Existing rows are kept; approve again to continue.';
    changed = true;
  }
  if (changed) store.save(campaign);
  return campaign;
}

module.exports = { Runner, reconcileInterrupted };
