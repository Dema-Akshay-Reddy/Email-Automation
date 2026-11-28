# ZENITH'26 — bulk personalised email

A small local app (Node.js + a browser page) that sends the ZENITH'26 invitation to your
ZENITH'26 participants one at a time, from your organization's official mailbox.
No n8n, no cloud service: everything runs on this computer and the log lives on disk.

What it guarantees:

- reads your Excel list, validates addresses, removes duplicates, keeps names as written;
- uses the email template **unchanged** — load any exported `.html` in the browser (or keep the bundled `ZENITH26_Email_Template.html`); only the greeting's word `Participant` becomes the recipient's name (`Dear Participant,` → `Dear <name>,`, keeping the template's salutation);
- sends nothing to participants until you send a test email and approve the campaign;
- sends one email at a time, with a configurable delay, batch pause and hourly/daily caps;
- rewrites the sending log after **every** attempt, so a crash never loses progress;
- never emails anyone already marked `Sent`, and resumes from the next unsent recipient;
- writes an Excel report plus a JSON summary at the end.

---

## 1. Run it

```bash
npm install          # once
cp .env.example .env # then edit .env (Windows: copy .env.example .env)
npm start
```

Then open **http://127.0.0.1:4321**. Keep the terminal open while sending.

`npm run check` verifies the template, spreadsheet parsing, validation, personalisation and
report writing without sending anything. Add `-- --smtp` to test the mailbox login too.

## 2. Configure `.env`

| Setting | Meaning |
| --- | --- |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE` | Your mail server. Microsoft 365: `smtp.office365.com`, `587`, `false`. Google Workspace: `smtp.gmail.com`, `465`, `true` (needs an app password issued by your Workspace admin). |
| `SMTP_USER`, `SMTP_PASS` | The mailbox login. Use an app password where the provider requires one. |
| `FROM_EMAIL`, `FROM_NAME` | What recipients see. `FROM_EMAIL` must be an address the account may send as; it defaults to `SMTP_USER`. |
| `SUBJECT` | Defaults to *Important updates for ZENITH 2K26 participants* |
| `DELAY_SECONDS` | Pause between two emails (default 3). |
| `BATCH_SIZE`, `BATCH_PAUSE_SECONDS` | Every N emails, pause for M seconds (default 50 / 60). |
| `MAX_PER_HOUR`, `MAX_PER_DAY` | Hard caps measured from the log; `0` = no cap. Set these to your provider's real limits. |
| `MAX_RETRIES` | Attempts per recipient across runs before it stays `Failed` (default 3). |
| `COOLDOWN_SECONDS` | Extra pause when the provider answers with a rate limit (default 300). |
| `PORT`, `DATA_DIR` | Local port and where the log/report are written (default `4321`, `data`). |

`.env` is git-ignored. Nothing is hardcoded in the app.

## 3. The steps in the browser

1. **Load the list** — pick the `.xlsx` (header row: `Name`, `Email`), type the test address,
   leave **Dry run** ticked for the first pass. You immediately see counts for valid,
   duplicate and invalid rows, with the reason for every skipped row.
2. **Load the template** — pick the `.html` file exported from your email designer and click
   **Use this template**. It is validated before it is used (a personalisation point such as
   `Dear Participant,` or `{{name}}` must exist) and the page shows the file, its size and its
   greeting. The last uploaded template stays active after a restart; every uploaded file is kept
   under `data/templates/`. If you change the template after sending a test email, the approve
   button locks again until you send a new test with the new template.
3. **Review** — the recipient table plus a live preview of the real email (click any row) show
   exactly what each person will get. **Send test email** delivers or saves a copy of the message.
4. **Approve** — the button stays disabled until a test email has been sent. It then asks for
   confirmation with the exact recipient count, sender and subject. Nothing is sent before that.
5. **Watch it run** — progress, sent/failed counts and the current recipient update live.
   **Stop after current email** pauses safely; approve again to continue.

## 4. Dry run

Dry run validates and previews but sends nothing to participants. If `SMTP_HOST` is empty, the
test email is written as a `.eml` file in `data/preview/` instead — open it in any mail client to
check images, links and the greeting without a mailbox.

## 5. Files it writes (`data/`)

| File | Content |
| --- | --- |
| `campaign.json` | The source of truth: every recipient with status, timestamp, message ID, error, attempts. Rewritten atomically after each attempt. |
| `zenith26-sending-log.xlsx` | Excel report: a **Summary** sheet and a **Sending Log** sheet. |
| `zenith26-final-report.json` | Same summary plus the full log, for tooling. |
| `preview/*.eml` | Test messages saved in dry-run mode. |
| `archive/*.json` | Snapshots taken whenever you upload again, so history is never lost. |
| `templates/*.html` | Every email template you uploaded, timestamped; the newest one is the one that will be sent. |
| `active-template.json` | Points at the template in use, so the choice survives a restart. |

## 6. Resuming, stopping, limits

- Uploading the same (or an updated) list again **continues** the campaign: existing rows keep
  their status, `Sent` recipients are skipped, `Pending` and retryable `Failed` rows continue.
  Tick "start a brand-new campaign" to archive and begin fresh.
- Authentication failures and quota/daily-limit answers **stop the campaign immediately** with
  a visible reason — nothing is retried blindly. Rate-limit answers pause for
  `COOLDOWN_SECONDS` and continue.
- Invalid addresses are marked permanent and never retried. Temporary network/SMTP errors are
  retried up to `MAX_RETRIES` with short backoff.
- If the app is killed *during* a send, that one recipient is marked
  `interrupted (delivery unknown)` and is **not** resent automatically, so nobody can receive
  the email twice. Check that person manually and resend from your mailbox if needed.
- The hourly/daily caps are computed from timestamps in the log, so they survive restarts.

## 7. Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Port 4321 is already in use` | Close the other app or set another `PORT` in `.env`. |
| `Template problem` pill | `ZENITH26_Email_Template.html` is missing or edited past recognition. Restore it. |
| `No Name/Email header row was found` | The first sheet needs a header row with `Name` and `Email`. |
| `authentication failure` | Wrong `SMTP_USER`/`SMTP_PASS`, or the tenant blocks SMTP AUTH / needs an app password. |
| Test email never arrives | Check spam, and confirm `FROM_EMAIL` is an address your provider allows. |

## 8. Deliberately not included

No certificates, PDFs, attachments, CertiGen or MongoDB — this app only sends the invitation.
No CC or BCC: every recipient gets a separate message with only their own address in it.
