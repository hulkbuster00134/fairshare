# FairShare

FairShare helps groups keep shared spending clear and split costs by what people actually consumed.

## Run locally

- Requires Node.js 24 or newer (Node 26 is recommended for the built-in SQLite module).
- Run `npm start`, then open `http://localhost:3000`.
- Data is stored in `data/fairshare.sqlite`. Set `FAIRSHARE_DATA_DIR` to move it.
- Set `PORT` to change the listening port. Set `NODE_ENV=production` behind HTTPS to enable the Secure session-cookie flag.

There are no third-party runtime dependencies. SQLite uses Node's built-in `node:sqlite` module and may show an experimental warning depending on the Node release.

## Guest identity and recovery

FairShare creates an opaque, random server session and stores only its SHA-256 digest in SQLite. The session cookie is HttpOnly, SameSite=Lax, and Secure in production. Guest identities get a one-time recovery key; keep it private. A key can restore the identity and its group memberships on another device. A newly generated key replaces the prior key.

## Phase checklist

- [x] Repository assessment: repository was empty; no framework, services, schema, dependencies, tests, deployment configuration, or existing records were present.
- [x] Phase 1 foundation: identity, avatar selection/upload, recovery, group creation/join, invitations, membership roles, group room, group chat, and basic security controls.
- [x] Phase 1 integration checks: session persistence, recovery, authorization, invitation lifecycle, group room, and discussion.
- [x] Phase 2: paise based expense ledger, payer and responsibility separation, equal/custom/individual allocations, balances, history, corrections, and audit trail.
- [x] Phase 2 integration checks: migrations, Phase 1 data preservation, authorization, idempotency, incomplete allocations, balance invariants, and group isolation.
- [x] Phase 3: receipt upload, OCR processing adapter, human review, member item selection, settlement, payment confirmation, disputes, deadlines, and immutable bill versions.
- [x] Bill accounting: included/excluded taxes, charges and discounts, explicit adjustment allocation policies, and exact paise reconciliation.
- [x] Settlement workflow integration checks for selections, payments, disputes, rounding, privacy, and reopening.
- [ ] OCR runtime provisioning and real receipt acceptance run (the OCR adapter is implemented, but Tesseract was not installable in this environment).

## Current technical boundary

Phase 2 keeps money in integer paise in the database and performs allocation and balance calculations on the server. Expense lines and line-level allocations provide a base for later receipt items and tax or discount lines. Each manual expense has one selected payer; the payer table supports more payers for future workflows. Expense corrections use version checks and preserve before/after snapshots in the audit table.

An incomplete allocation stays visible as pending. The unmatched amount is held out of member net balances until responsibility is recorded; it is never assigned to the payer or spread among the group. Pending amounts are shown separately so the recorded group member balances still sum to zero.

Recovery keys are bearer credentials: members should save them securely. Deployment should use HTTPS, private persistent storage, scheduled SQLite backup, and an operational process manager.

## Phase 3 scanner status

The scanner supports admin-only JPG, PNG, and PDF uploads up to 10 MB, signature and MIME checks, SHA-256 duplicate checks per group, private receipt storage, editable integer-paise bill drafts, discrepancy reasons, immutable bill versions, audit history, admin publication, and member read access. OCR runs Tesseract TSV extraction with confidence tracking; PDFs are rasterized using Poppler `pdftoppm` (first 10 pages at 250 dpi). The editor preserves OCR warnings and requires human review before publishing.

OCR setup and the Windows/Linux installation commands are in [docs/OCR-SETUP.md](docs/OCR-SETUP.md). The OCR adapter is active, but in this Windows workspace the Tesseract installer download stalled and neither the executable nor English trained data is available, so a real receipt extraction could not be verified here. When the executable is absent, the endpoint reports `unavailable` and does not fabricate extracted fields. Uploaded receipts can still be reviewed and entered manually before publication.

## Expense claims and settlement

Members can claim items by quantity, percentage, exact amount, or equal sharing; they can also submit an explicit “none consumed” reason. Admins see selection status, set a deadline, record in-app reminders, resolve disputes, review unclaimed items, and allocate taxes, charges, and discounts with explicit policies. Finalization requires all members to respond and every unclaimed food amount to be assigned with a reason. Payment submissions remain pending until an admin confirms them. Reopening creates a new bill version and resets member selections for reconfirmation while retaining the prior liability and audit history.
# fairshare
