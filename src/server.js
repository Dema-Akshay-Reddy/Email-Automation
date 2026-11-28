'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { getConfig } = require('./config');
const { Store } = require('./store');
const { loadTemplate, loadTemplateFromHtml, renderEmail } = require('./template');
const { readWorkbook, normalizeRecipients } = require('./recipients');
const { Runner, reconcileInterrupted } = require('./runner');
const { buildSummary, writeReports } = require('./report');
const { createTransport, sendOne, verifyTransport, classify } = require('./mailer');

const config = getConfig();
const store = new Store(config);
const runner = new Runner(config, store);

const PUBLIC_DIR = path.join(config.root, 'public');
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
};

reconcileInterrupted(store, config);

function templateStatus() {
  try {
    const template = loadTemplate(config.templateFile);
    let modifiedAt = 0;
    try {
      modifiedAt = fs.statSync(template.source).mtimeMs;
    } catch (error) {
      /* status only */
    }
    return {
      ok: true,
      length: template.length,
      mode: template.mode,
      salutation: template.salutation,
      warnings: template.warnings,
      file: path.basename(template.source),
      title: template.subjectTitle,
      modifiedAt,
      uploaded: path.resolve(template.source).startsWith(path.resolve(config.templateDir) + path.sep),
    };
  } catch (error) {
    return { ok: false, error: error.message, hint: error.hint || '' };
  }
}

function campaignMeta(campaign) {
  if (!campaign) return null;
  return {
    id: campaign.id,
    createdAt: campaign.createdAt,
    sourceFile: campaign.sourceFile,
    sheetName: campaign.sheetName,
    mode: campaign.mode,
    sender: campaign.sender,
    fromName: campaign.fromName,
    subject: campaign.subject,
    counts: campaign.counts,
    invalid: (campaign.invalid || []).slice(0, 300),
    duplicates: (campaign.duplicates || []).slice(0, 300),
    testEmail: campaign.testEmail || '',
    approvedAt: campaign.approvedAt || null,
    run: campaign.run || { state: 'idle' },
    tally: Store.tally(campaign),
    template: campaign.template || null,
    summary: buildSummary(campaign, config),
  };
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function readJson(req, limitBytes = 40 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(Object.assign(new Error('Upload is too large.'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (error) {
        reject(Object.assign(new Error('Request body is not valid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(res, entry) {
  const [file, type] = entry;
  const full = path.join(PUBLIC_DIR, file);
  fs.readFile(full, (error, data) => {
    if (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(data);
  });
}

function serveDownload(res, file, downloadName, type) {
  if (!fs.existsSync(file)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Generate the report first.');
    return;
  }
  res.writeHead(200, {
    'Content-Type': type,
    'Content-Length': fs.statSync(file).size,
    'Content-Disposition': 'attachment; filename="' + downloadName + '"',
  });
  fs.createReadStream(file).pipe(res);
}

async function handleApi(req, res, url) {
  const route = url.pathname;

  if (req.method === 'GET' && route === '/api/status') {
    const campaign = store.load();
    return sendJson(res, 200, {
      ok: true,
      config: {
        smtpConfigured: config.smtpConfigured,
        smtpHost: config.smtp.host || '',
        smtpPort: config.smtp.port,
        smtpSecure: config.smtp.secure,
        fromEmail: config.fromEmail,
        fromName: config.fromName,
        subject: config.subject,
        delaySeconds: config.delaySeconds,
        batchSize: config.batchSize,
        batchPauseSeconds: config.batchPauseSeconds,
        maxPerHour: config.maxPerHour,
        maxPerDay: config.maxPerDay,
        maxRetries: config.maxRetries,
        cooldownSeconds: config.cooldownSeconds,
        dataDir: config.dataDir,
        reportXlsx: path.basename(config.reportXlsx),
        envFile: path.join(config.root, '.env'),
      },
      template: templateStatus(),
      campaign: campaignMeta(campaign),
      runner: { ...runner.snapshot(), busy: runner.isBusy() },
    });
  }

  if (req.method === 'POST' && route === '/api/smtp-test') {
    const transport = createTransport(config);
    const result = await verifyTransport(transport);
    return sendJson(res, 200, result);
  }

  if (req.method === 'POST' && route === '/api/campaign') {
    if (runner.isBusy()) {
      return sendJson(res, 409, { error: 'A campaign is currently sending. Stop it before uploading a new list.' });
    }
    const body = await readJson(req);
    if (!body.dataBase64) {
      return sendJson(res, 400, { error: 'No spreadsheet data was uploaded.' });
    }

    let buffer;
    try {
      buffer = Buffer.from(String(body.dataBase64), 'base64');
    } catch (error) {
      return sendJson(res, 400, { error: 'The uploaded file could not be decoded.' });
    }
    if (buffer.length === 0) return sendJson(res, 400, { error: 'The uploaded file is empty.' });
    if (buffer.length > 25 * 1024 * 1024) return sendJson(res, 413, { error: 'The spreadsheet is larger than 25 MB.' });

    const template = loadTemplate(config.templateFile);
    const { rows, sheetName } = await readWorkbook(buffer);
    const list = normalizeRecipients(rows);

    const dryRun = body.dryRun !== false;
    const testEmail = String(body.testEmail || '').trim();

    const { campaign, added, reactivated } = store.init({
      sourceFile: String(body.filename || 'participants.xlsx'),
      sheetName,
      mode: dryRun ? 'dry-run' : 'live',
      template,
      list,
      config,
      fresh: Boolean(body.fresh),
      testEmail,
    });

    return sendJson(res, 200, {
      ok: true,
      added,
      reactivated,
      campaign: campaignMeta(campaign),
      template: templateStatus(),
    });
  }

  if (req.method === 'POST' && route === '/api/template') {
    if (runner.isBusy()) {
      return sendJson(res, 409, { error: 'A campaign is currently sending. Stop it before changing the email template.' });
    }
    const body = await readJson(req);
    if (!body.dataBase64) return sendJson(res, 400, { error: 'No template file was uploaded.' });

    let buffer;
    try {
      buffer = Buffer.from(String(body.dataBase64), 'base64');
    } catch (error) {
      return sendJson(res, 400, { error: 'The uploaded template could not be decoded.' });
    }
    if (buffer.length === 0) return sendJson(res, 400, { error: 'The uploaded template is empty.' });
    if (buffer.length > 5 * 1024 * 1024) return sendJson(res, 413, { error: 'The template is larger than 5 MB.' });

    const html = buffer.toString('utf8');
    let template;
    try {
      template = loadTemplateFromHtml(html, String(body.filename || 'template.html'));
    } catch (error) {
      return sendJson(res, 400, { error: error.message, hint: error.hint || '' });
    }

    const safeName =
      path
        .basename(String(body.filename || 'template.html'))
        .replace(/[^A-Za-z0-9._-]/g, '_')
        .slice(-80) || 'template.html';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const target = path.join(config.templateDir, stamp + '-' + safeName);

    fs.mkdirSync(config.templateDir, { recursive: true });
    fs.writeFileSync(target, html, 'utf8');
    fs.writeFileSync(
      config.templatePointer,
      JSON.stringify({ path: target, originalName: safeName, savedAt: new Date().toISOString() }, null, 2),
      'utf8'
    );
    // Apply immediately for this run; the pointer file applies it again after a restart.
    config.templateFile = target;

    // Keep the campaign record honest about which template is going out.
    const campaign = store.load();
    if (campaign) {
      campaign.template = {
        path: target,
        length: template.length,
        mode: template.mode,
        warnings: template.warnings,
        originalName: safeName,
      };
      store.save(campaign);
    }

    return sendJson(res, 200, {
      ok: true,
      file: path.basename(target),
      originalName: safeName,
      title: template.subjectTitle,
      warnings: template.warnings,
      template: templateStatus(),
    });
  }

  if (req.method === 'GET' && route === '/api/recipients') {
    const campaign = store.load();
    if (!campaign) return sendJson(res, 404, { error: 'No campaign yet.' });
    const rows = campaign.rows.map((row) => ({
      name: row.name,
      email: row.email,
      emailKey: row.emailKey,
      status: row.status === 'Sending' ? 'Sending (interrupted)' : row.status,
      attempts: Number(row.attempts || 0),
      timestamp: row.timestamp || '',
      errorMessage: row.errorMessage || '',
      errorClass: row.errorClass || '',
      active: row.active !== false,
    }));
    return sendJson(res, 200, { ok: true, rows });
  }

  if (req.method === 'GET' && route === '/api/preview') {
    // A list is optional: the template can be previewed before any Excel is loaded.
    const campaign = store.load();
    const key = String(url.searchParams.get('key') || '').toLowerCase();
    const row = campaign
      ? campaign.rows.find((entry) => entry.emailKey === key) || campaign.rows.find((entry) => entry.active !== false)
      : null;
    const template = loadTemplate(config.templateFile);
    const name = row ? row.name : 'Sample Participant';
    const { html, greeting } = renderEmail(template, name);
    return sendJson(res, 200, {
      ok: true,
      name,
      email: row ? row.email : '',
      greeting,
      html,
      subject: config.subject,
      sender: config.fromEmail,
      template: {
        file: path.basename(template.source),
        uploaded: path.resolve(template.source).startsWith(path.resolve(config.templateDir) + path.sep),
      },
    });
  }

  if (req.method === 'POST' && route === '/api/test-email') {
    const campaign = store.load();
    if (!campaign) return sendJson(res, 400, { error: 'Upload a participant list first.' });
    const body = await readJson(req);
    const to = String(body.to || campaign.testEmail || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[A-Za-z]{2,}$/.test(to)) {
      return sendJson(res, 400, { error: 'Enter a valid test email address.' });
    }
    const template = loadTemplate(config.templateFile);
    const wantedKey = String(body.key || '').toLowerCase();
    const sample =
      campaign.rows.find((row) => row.active !== false && wantedKey && row.emailKey === wantedKey) ||
      campaign.rows.find((row) => row.active !== false) ||
      { name: 'Participant' };
    const { html } = renderEmail(template, sample.name);

    if (!config.smtpConfigured) {
      const file = runner.writePreview(campaign, to, sample.name);
      return sendJson(res, 200, {
        ok: true,
        mode: 'preview',
        message:
          'SMTP is not configured, so no email was sent. A preview of the exact message was saved to ' +
          file +
          ' — open it with any mail client to check images, links and the greeting.',
        file,
        sampleName: sample.name,
      });
    }

    let transport;
    try {
      transport = createTransport(config);
      const info = await sendOne(config, transport, { to, subject: config.subject, html });
      return sendJson(res, 200, {
        ok: true,
        mode: 'smtp',
        messageId: info.messageId,
        message: 'Test email sent to ' + to + ' (personalised for "' + sample.name + '"). Check images, links and the greeting before approving.',
        sampleName: sample.name,
      });
    } catch (error) {
      const info = classify(error);
      return sendJson(res, 502, {
        ok: false,
        mode: 'smtp',
        error: info.errorClass + ': ' + info.message,
        hint: 'Nothing was sent to participants. Fix the SMTP settings in .env and restart the app if needed.',
      });
    }
  }

  if (req.method === 'POST' && route === '/api/approve') {
    try {
      await runner.start();
      return sendJson(res, 202, { ok: true, runner: runner.snapshot() });
    } catch (error) {
      return sendJson(res, 409, { error: error.message });
    }
  }

  if (req.method === 'POST' && route === '/api/stop') {
    const stopped = runner.stop();
    return sendJson(res, 200, { ok: true, stopping: stopped });
  }

  if (req.method === 'POST' && route === '/api/report') {
    const campaign = store.load();
    if (!campaign) return sendJson(res, 400, { error: 'No campaign yet.' });
    const result = await writeReports(campaign, config);
    return sendJson(res, 200, { ok: true, ...result });
  }

  if (req.method === 'GET' && (route === '/api/report.xlsx' || route === '/api/report.json')) {
    const campaign = store.load();
    if (!campaign) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Load a participant list first.');
      return;
    }
    // Always regenerate so a download reflects the latest send state.
    await writeReports(campaign, config);
    if (route === '/api/report.xlsx') {
      return serveDownload(res, config.reportXlsx, 'zenith26-sending-log.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    }
    return serveDownload(res, config.reportJson, 'zenith26-final-report.json', 'application/json; charset=utf-8');
  }

  return sendJson(res, 404, { error: 'Unknown endpoint.' });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || '127.0.0.1'));

  // Local-only app: refuse cross-site browser requests.
  const origin = req.headers.origin;
  if (origin && origin !== 'http://' + req.headers.host) {
    return sendJson(res, 403, { error: 'Cross-origin request refused.' });
  }
  if (req.method === 'POST' && !String(req.headers['content-type'] || '').includes('application/json')) {
    return sendJson(res, 415, { error: 'Send application/json.' });
  }

  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return;
    }
    const entry = STATIC_FILES[url.pathname];
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    serveStatic(res, entry);
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, error.status || 500, { error: error.message, hint: error.hint || '' });
    } else {
      res.end();
    }
  }
});

server.listen(config.port, config.host, () => {
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : config.port;
  const url = 'http://' + config.host + ':' + boundPort;
  const template = templateStatus();
  const campaign = store.load();

  console.log('');
  console.log('  ZENITH\u201926 bulk email');
  console.log('  ' + '\u2500'.repeat(46));
  console.log('  Open        ' + url);
  console.log('  Data folder ' + config.dataDir);
  const smtpLine = config.smtpConfigured
    ? config.smtp.host + ':' + config.smtp.port + ' as ' + config.fromEmail
    : config.smtp.host
      ? 'incomplete — ' + config.smtp.host + ':' + config.smtp.port + ' but SMTP_USER / SMTP_PASS are empty in .env'
      : 'NOT configured — set SMTP_HOST, SMTP_USER, SMTP_PASS in .env';
  console.log('  SMTP        ' + smtpLine);
  console.log(
    '  Template    ' +
      (template.ok
        ? path.basename(config.templateFile) + ' (' + template.length + ' chars, greeting "' + template.salutation + '")'
        : 'ERROR: ' + template.error)
  );
  if (campaign) {
    const tally = Store.tally(campaign);
    console.log('  Campaign    ' + campaign.sourceFile + ' — ' + tally.sent + ' sent, ' + tally.pending + ' pending, ' + tally.failed + ' failed');
  } else {
    console.log('  Campaign    none yet — upload a list in the browser');
  }
  console.log('');
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error('Port ' + config.port + ' is already in use. Close the other app or set PORT in .env.');
  } else {
    console.error('Server error: ' + error.message);
  }
  process.exit(1);
});

process.on('SIGINT', () => {
  if (runner.isBusy()) {
    console.log('\n  Stopping after the current email. Run the app again to resume; sent recipients are skipped.');
    runner.stop();
    setTimeout(() => process.exit(0), 1500);
  } else {
    process.exit(0);
  }
});
