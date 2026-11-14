'use strict';

const ExcelJS = require('exceljs');

const NAME_HEADERS = ['name', 'fullname', 'participantname', 'studentname', 'displayname'];
const EMAIL_HEADERS = ['email', 'emailaddress', 'emailid', 'mail', 'mailid'];

// Deliberately strict: one @, no spaces, a dot-separated domain with a real TLD.
const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

class ListError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'ListError';
    this.hint = hint || '';
  }
}

const normalizeKey = (value) => String(value).toLowerCase().replace(/[^a-z]/g, '');
const squash = (value) => String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();

function cellText(cell) {
  if (!cell) return '';
  const value = cell.value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value.richText)) return value.richText.map((part) => part.text || '').join('');
  if (value.richText) return String(value.richText);
  if (value.text !== undefined) return String(value.text);
  if (value.result !== undefined) return String(value.result);
  if (value.hyperlink) return String(value.hyperlink);
  return String(value);
}

function findColumn(headers, candidates) {
  for (const wanted of candidates) {
    const exact = headers.findIndex((h) => h.key === wanted);
    if (exact !== -1) return exact;
  }
  for (const wanted of candidates) {
    const partial = headers.findIndex((h) => h.key.includes(wanted));
    if (partial !== -1) return partial;
  }
  return -1;
}

/** Reads the first non-empty worksheet and returns one object per data row. */
async function readWorkbook(buffer) {
  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(buffer);
  } catch (error) {
    throw new ListError(
      'That file could not be read as an .xlsx workbook.',
      'Re-save the participant list as Excel Workbook (.xlsx) and upload it again.'
    );
  }

  const sheet = workbook.worksheets.find((ws) => ws.rowCount > 0 && ws.columnCount > 0);
  if (!sheet) throw new ListError('The workbook is empty.', 'The first sheet must contain a header row with Name and Email.');

  // The header row is usually row 1, but allow a title/padding row above it.
  let headerRow = 0;
  let nameCol = -1;
  let emailCol = -1;

  for (let rowNumber = 1; rowNumber <= Math.min(10, sheet.rowCount); rowNumber++) {
    const row = sheet.getRow(rowNumber);
    const headers = [];
    for (let col = 1; col <= Math.max(row.cellCount, sheet.columnCount); col++) {
      headers.push({ index: col, key: normalizeKey(cellText(row.getCell(col))), text: cellText(row.getCell(col)) });
    }
    const candidateName = findColumn(headers, NAME_HEADERS);
    const candidateEmail = findColumn(headers, EMAIL_HEADERS);
    if (candidateName !== -1 && candidateEmail !== -1) {
      headerRow = rowNumber;
      nameCol = headers[candidateName].index;
      emailCol = headers[candidateEmail].index;
      break;
    }
  }

  if (headerRow === 0) {
    throw new ListError(
      'No Name/Email header row was found in the first 10 rows of "' + sheet.name + '".',
      'Add a header row with the columns Name and Email (any order) above the data.'
    );
  }

  const rows = [];
  for (let rowNumber = headerRow + 1; rowNumber <= sheet.rowCount; rowNumber++) {
    const row = sheet.getRow(rowNumber);
    const name = cellText(row.getCell(nameCol));
    const email = cellText(row.getCell(emailCol));
    if (!name.trim() && !email.trim()) continue;
    rows.push({ excelRow: rowNumber, name, email });
  }

  return { rows, sheetName: sheet.name, headerRow };
}

/** Validates, trims, de-duplicates (case-insensitive) and keeps names as written. */
function normalizeRecipients(rows) {
  const valid = [];
  const invalid = [];
  const duplicates = [];
  const seen = new Map();

  for (const row of rows) {
    const name = squash(row.name);
    const email = squash(row.email).replace(/[<>\s]/g, '');

    if (!name && !email) continue;
    if (!name) {
      invalid.push({ excelRow: row.excelRow, name: '', email, reason: 'Missing name' });
      continue;
    }
    if (!email) {
      invalid.push({ excelRow: row.excelRow, name, email: '', reason: 'Missing email address' });
      continue;
    }
    if (!EMAIL_RE.test(email)) {
      invalid.push({ excelRow: row.excelRow, name, email, reason: 'Invalid email address' });
      continue;
    }

    const emailKey = email.toLowerCase();
    if (seen.has(emailKey)) {
      duplicates.push({
        excelRow: row.excelRow,
        name,
        email,
        reason: 'Duplicate of row ' + seen.get(emailKey),
      });
      continue;
    }
    seen.set(emailKey, row.excelRow);
    valid.push({ name, email, emailKey, excelRow: row.excelRow });
  }

  if (valid.length === 0) {
    throw new ListError(
      'No valid recipients were found (' + rows.length + ' row(s) read, ' + invalid.length + ' invalid, ' + duplicates.length + ' duplicate(s)).',
      'Check that the Name and Email columns contain usable data.'
    );
  }

  return {
    valid,
    invalid,
    duplicates,
    counts: {
      totalRecords: rows.length,
      validRecipients: valid.length,
      invalidSkipped: invalid.length,
      duplicateSkipped: duplicates.length,
    },
  };
}

module.exports = { readWorkbook, normalizeRecipients, ListError, EMAIL_RE };
