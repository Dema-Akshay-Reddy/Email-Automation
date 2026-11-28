'use strict';

/**
 * Offline sanity check: template, spreadsheet parsing, validation, de-duplication,
 * personalisation and report writing. Sends no email.
 *
 *   npm run check
 *   npm run check -- --smtp     # also tests the SMTP login from .env
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');
const { getConfig } = require('../src/config');
const { loadTemplate, loadTemplateFromHtml, renderEmail } = require('../src/template');
const { readWorkbook, normalizeRecipients } = require('../src/recipients');
const { createTransport, verifyTransport } = require('../src/mailer');
const { writeReports } = require('../src/report');
const { Store } = require('../src/store');

const ok = (label, detail) => console.log('  \u2713 ' + label + (detail ? ' — ' + detail : ''));

async function sampleWorkbook() {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Participants');
  sheet.addRow(['Name', 'Email']);
  sheet.addRow(['Rahul Sharma', 'rahul@example.com']);
  sheet.addRow(['Ananya Rao', 'ANANYA@example.com']);
  sheet.addRow(['Duplicate Rahul', 'rahul@EXAMPLE.com']);
  sheet.addRow(['Bad Address', 'not-an-email']);
  sheet.addRow(['', 'noname@example.com']);
  sheet.addRow(['Sneha P', 'sneha@example.co.in']);
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

(async () => {
  const config = getConfig();
  console.log('\nZENITH\'26 mailer — self check\n');

  const template = loadTemplate(config.templateFile);
  ok('template loaded', template.length + ' characters, greeting mode "' + template.mode + '"');
  if (template.warnings.length) console.log('    warnings: ' + template.warnings.join('; '));

  // The browser upload path validates the same HTML before saving it.
  const uploaded = loadTemplateFromHtml(template.html, 'uploaded copy');
  if (uploaded.length !== template.length || uploaded.mode !== template.mode) {
    throw new Error('an uploaded template is not validated the same way as the file on disk');
  }
  ok('template upload path', 'accepts the same file (' + uploaded.salutation + ' Participant,)');

  const rows = await readWorkbook(await sampleWorkbook());
  const list = normalizeRecipients(rows.rows);
  ok('spreadsheet parsed', rows.rows.length + ' data rows');
  ok('validation', list.counts.validRecipients + ' valid, ' + list.counts.invalidSkipped + ' invalid, ' + list.counts.duplicateSkipped + ' duplicate');
  if (list.counts.validRecipients !== 3 || list.counts.invalidSkipped !== 2 || list.counts.duplicateSkipped !== 1) {
    throw new Error('validation counts are wrong');
  }
  ok('names preserved', list.valid.map((r) => r.name).join(', '));

  const rendered = renderEmail(template, 'Rahul Sharma');
  if (
    !rendered.html.includes(rendered.greeting) ||
    !rendered.html.includes('Rahul Sharma,') ||
    /\b(Hi|Dear|Hello)\s+Participant,/.test(rendered.html)
  ) {
    throw new Error('personalisation failed');
  }
  if (rendered.html.length < template.length - 50) throw new Error('the template body was truncated');
  ok('personalised greeting', '"' + rendered.greeting + '"');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'z26-report-'));
  const campaign = {
    id: 'selfcheck',
    createdAt: new Date().toISOString(),
    sourceFile: 'sample.xlsx',
    sheetName: 'Participants',
    mode: 'dry-run',
    sender: config.fromEmail || 'noreply@example.com',
    fromName: config.fromName,
    subject: config.subject,
    counts: list.counts,
    invalid: list.invalid,
    duplicates: list.duplicates,
    rows: list.valid.map((entry, index) => ({
      ...entry,
      status: index === 0 ? 'Sent' : 'Pending',
      attempts: index === 0 ? 1 : 0,
      messageId: index === 0 ? '<selfcheck@local>' : '',
      timestamp: index === 0 ? new Date().toISOString() : '',
      errorMessage: '',
      retryable: true,
      active: true,
    })),
    run: { state: 'idle' },
  };
  campaign.tally = Store.tally(campaign);

  const report = await writeReports(campaign, { ...config, dataDir: tmp, reportXlsx: path.join(tmp, 'log.xlsx'), reportJson: path.join(tmp, 'log.json'), campaignFile: path.join(tmp, 'campaign.json') });
  const written = new ExcelJS.Workbook();
  await written.xlsx.readFile(report.files.xlsx);
  ok('Excel report', written.worksheets.map((ws) => ws.name).join(' + ') + ', ' + report.summary.successfullyAccepted + ' sent / ' + report.summary.pending + ' pending');
  fs.rmSync(tmp, { recursive: true, force: true });

  console.log('\n  Config: SMTP ' + (config.smtpConfigured ? config.smtp.host + ':' + config.smtp.port + ' as ' + config.fromEmail : 'NOT configured (.env)'));
  console.log('  Data folder: ' + config.dataDir);

  if (process.argv.includes('--smtp')) {
    console.log('\n  Testing SMTP login…');
    const result = await verifyTransport(createTransport(config));
    console.log('  ' + (result.ok ? '\u2713 ' : '\u2717 ') + result.message);
    if (!result.ok) process.exitCode = 1;
  }

  console.log('\n  All local checks passed.\n');
})().catch((error) => {
  console.error('\n  Check failed: ' + error.message + '\n');
  process.exit(1);
});
