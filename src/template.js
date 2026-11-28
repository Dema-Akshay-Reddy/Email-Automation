'use strict';

const fs = require('fs');

// The template's greeting line; its salutation is kept ("Hi", "Dear" or "Hello").
const GREETING_RE = /\b(Hi|Dear|Hello)\s+Participant,/;

class TemplateError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'TemplateError';
    this.hint = hint || '';
  }
}

/**
 * Checks an HTML email is usable as-is.
 * The body is never rewritten: only the greeting token is replaced at send time.
 */
function inspectTemplate(html, source) {
  if (html.trim().length < 2000) {
    throw new TemplateError(
      'The email template is only ' + html.trim().length + ' characters long, so it looks empty or truncated.',
      'Upload the complete .html file exported from your email designer.'
    );
  }
  if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html)) {
    throw new TemplateError(
      'The email template is not a complete HTML document (missing <html> or </html>).',
      'Upload the full exported .html document, not a fragment or a screenshot.'
    );
  }

  const usesPlaceholder = html.includes('{{name}}');
  const greetingMatch = html.match(GREETING_RE);
  if (!usesPlaceholder && !greetingMatch) {
    throw new TemplateError(
      'No personalisation point was found: the template has neither {{name}} nor a greeting line such as "Dear Participant,".',
      'Add a greeting line like "Dear Participant," (or the {{name}} token) to the template, then upload it again.'
    );
  }

  const warnings = [];
  const relativeImage = html.match(/<img\b[^>]*\bsrc=["'](?!https?:|data:|cid:)([^"']+)["']/i);
  if (relativeImage) {
    warnings.push(
      'an image uses the relative path "' + relativeImage[1] + '" — email clients need a full https:// URL'
    );
  }

  return {
    html,
    length: html.length,
    mode: usesPlaceholder ? 'placeholder' : 'greeting',
    salutation: greetingMatch ? greetingMatch[1] : 'Hi',
    source,
    warnings,
    subjectTitle: (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '',
  };
}

/** Loads a template from disk (the bundled one or one uploaded in the browser). */
function loadTemplate(file) {
  if (!fs.existsSync(file)) {
    throw new TemplateError(
      'Email template not found: ' + file,
      'Upload the template again in the browser, or put ZENITH26_Email_Template.html back in the project folder.'
    );
  }
  return inspectTemplate(fs.readFileSync(file, 'utf8'), file);
}

/** Validates an uploaded template without writing it anywhere. */
function loadTemplateFromHtml(html, source) {
  return inspectTemplate(String(html), source || 'uploaded template');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Returns the email HTML with only the greeting changed to "<Salutation> <name>,".
 * Styles, images, links, the CTA and the layout are left untouched.
 */
function renderEmail(template, name) {
  const safeName = escapeHtml(name);
  const salutation = template.salutation || 'Hi';
  const greeting = salutation + ' ' + safeName + ',';

  if (template.mode === 'placeholder') {
    return { html: template.html.split('{{name}}').join(safeName), greeting };
  }

  // Replace only the word "Participant" inside that greeting line.
  const match = template.html.match(GREETING_RE);
  if (!match) {
    throw new TemplateError('The greeting line ("' + salutation + ' Participant,") disappeared from the template.');
  }
  const index = match.index;
  return {
    html: template.html.slice(0, index) + greeting + template.html.slice(index + match[0].length),
    greeting,
  };
}

module.exports = { loadTemplate, loadTemplateFromHtml, inspectTemplate, renderEmail, escapeHtml, TemplateError };
