'use strict';

const fs = require('fs');

class TemplateError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'TemplateError';
    this.hint = hint || '';
  }
}

/**
 * Loads ZENITH26_Email_Template.html and checks it is usable as-is.
 * The email body is never rewritten: only the greeting token is replaced at send time.
 */
function loadTemplate(file) {
  if (!fs.existsSync(file)) {
    throw new TemplateError(
      'Email template not found: ' + file,
      'Put ZENITH26_Email_Template.html back in the project folder.'
    );
  }

  const html = fs.readFileSync(file, 'utf8');

  if (html.trim().length < 2000) {
    throw new TemplateError(
      'The email template is only ' + html.trim().length + ' characters long, so it looks empty or truncated.',
      'Restore the original ZENITH26_Email_Template.html.'
    );
  }
  if (!/<html[\s>]/i.test(html) || !/<\/html>/i.test(html)) {
    throw new TemplateError(
      'The email template is not a complete HTML document (missing <html> or </html>).',
      'Restore the original ZENITH26_Email_Template.html.'
    );
  }

  const usesPlaceholder = html.includes('{{name}}');
  const usesGreeting = html.includes('Hi Participant,');
  if (!usesPlaceholder && !usesGreeting) {
    throw new TemplateError(
      'No personalisation point was found: the template has neither {{name}} nor the original greeting "Hi Participant,".',
      'The greeting cannot be personalised without one of those tokens.'
    );
  }

  const warnings = [];
  for (const required of [
    'https://www.zenith2k26.tech/',
    'email-hero-logos.png',
    'email-identity.png',
    'email-footer-wordmark.png',
    'email-shell-texture.jpg',
  ]) {
    if (!html.includes(required)) warnings.push('Template no longer references ' + required);
  }

  return {
    html,
    length: html.length,
    mode: usesPlaceholder ? 'placeholder' : 'greeting',
    source: file,
    warnings,
    subjectTitle: (html.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '',
  };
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
 * Returns the email HTML with only the greeting changed to "Hi <name>,".
 * Styles, images, links, the CTA and the layout are left untouched.
 */
function renderEmail(template, name) {
  const safeName = escapeHtml(name);
  const greeting = 'Hi ' + safeName + ',';

  if (template.mode === 'placeholder') {
    return { html: template.html.split('{{name}}').join(safeName), greeting };
  }

  const anchor = 'Hi Participant,';
  const index = template.html.indexOf(anchor);
  if (index === -1) {
    throw new TemplateError('The greeting "Hi Participant," disappeared from the template.');
  }
  return {
    html: template.html.slice(0, index) + greeting + template.html.slice(index + anchor.length),
    greeting,
  };
}

module.exports = { loadTemplate, renderEmail, escapeHtml, TemplateError };
