'use strict';

const fs = require('fs');
const ExcelJS = require('exceljs');
const { Store } = require('./store');

/** Numbers used by the final report, all derived from the persisted campaign. */
function buildSummary(campaign, config) {
  const tally = Store.tally(campaign);
  const counts = campaign.counts || {};

  return {
    event: 'ZENITH\u201926 – The AI Voyage',
    sender: campaign.sender || config.fromEmail,
    senderName: campaign.fromName || config.fromName,
    subject: campaign.subject || config.subject,
    mode: campaign.mode,
    totalRecordsInExcel: counts.totalRecords || 0,
    validRecipients: counts.validRecipients || 0,
    invalidRecordsSkipped: counts.invalidSkipped || 0,
    duplicateEmailsSkipped: counts.duplicateSkipped || 0,
    totalEmailsAttempted: tally.attempted,
    successfullyAccepted: tally.sent,
    failed: tally.failed,
    pending: tally.pending,
    skipped: tally.skipped,
    startTime: (campaign.run && campaign.run.startedAt) || campaign.createdAt || '',
    completionTime: (campaign.run && campaign.run.finishedAt) || '',
    logFile: config.campaignFile,
    excelReport: config.reportXlsx,
    jsonReport: config.reportJson,
  };
}

function markHeader(row) {
  row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF101013' } };
}

async function writeReports(campaign, config) {
  const summary = buildSummary(campaign, config);
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ZENITH26 Mailer';
  workbook.created = new Date();

  const summarySheet = workbook.addWorksheet('Summary');
  summarySheet.columns = [
    { header: 'Item', key: 'item', width: 34 },
    { header: 'Value', key: 'value', width: 72 },
  ];
  markHeader(summarySheet.getRow(1));
  summarySheet.addRows([
    { item: 'Event', value: summary.event },
    { item: 'Sender', value: summary.sender },
    { item: 'Subject', value: summary.subject },
    { item: 'Mode', value: summary.mode === 'dry-run' ? 'Dry run (no participant emails)' : 'Live' },
    { item: 'Total records in Excel', value: summary.totalRecordsInExcel },
    { item: 'Valid recipients', value: summary.validRecipients },
    { item: 'Invalid records skipped', value: summary.invalidRecordsSkipped },
    { item: 'Duplicate email addresses skipped', value: summary.duplicateEmailsSkipped },
    { item: 'Total emails attempted', value: summary.totalEmailsAttempted },
    { item: 'Successfully accepted by provider', value: summary.successfullyAccepted },
    { item: 'Failed', value: summary.failed },
    { item: 'Pending', value: summary.pending },
    { item: 'Marked skipped', value: summary.skipped },
    { item: 'Start time', value: summary.startTime },
    { item: 'Completion time', value: summary.completionTime },
    { item: 'Log file', value: summary.logFile },
  ]);

  const logSheet = workbook.addWorksheet('Sending Log', { views: [{ state: 'frozen', ySplit: 1 }] });
  logSheet.columns = [
    { header: 'Name', key: 'name', width: 28 },
    { header: 'Email', key: 'email', width: 34 },
    { header: 'Status', key: 'status', width: 12 },
    { header: 'Timestamp', key: 'timestamp', width: 26 },
    { header: 'Message ID', key: 'messageId', width: 40 },
    { header: 'Error Message', key: 'errorMessage', width: 60 },
    { header: 'Attempts', key: 'attempts', width: 10 },
    { header: 'Error Class', key: 'errorClass', width: 34 },
  ];
  markHeader(logSheet.getRow(1));
  for (const row of campaign.rows) {
    logSheet.addRow({
      name: row.name || '',
      email: row.email || '',
      status: row.status === 'Sending' ? 'Sending (interrupted)' : row.status || 'Pending',
      timestamp: row.timestamp || '',
      messageId: row.messageId || '',
      errorMessage: row.errorMessage || '',
      attempts: Number(row.attempts || 0),
      errorClass: row.errorClass || '',
    });
  }

  fs.mkdirSync(config.dataDir, { recursive: true });
  await workbook.xlsx.writeFile(config.reportXlsx);
  fs.writeFileSync(
    config.reportJson,
    JSON.stringify({ summary, campaign: { counts: campaign.counts, invalid: campaign.invalid, duplicates: campaign.duplicates, rows: campaign.rows } }, null, 2),
    'utf8'
  );

  return { summary, files: { xlsx: config.reportXlsx, json: config.reportJson } };
}

module.exports = { buildSummary, writeReports };
