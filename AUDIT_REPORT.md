# WABA Billing System - Code Audit Report

**Audit date:** 2026-11-19  
**Repository:** `D:\wababillingsystem`  
**Scope:** Full application source, backend API, database schema/migrations, build and deployment configuration, dependency audit.  
**Audit type:** Static code review and build verification. No live Supabase/Render credentials, production database migration, browser DAST, or load testing were available.

## Executive Summary

The recent hardening work is a solid improvement: the browser is gated by Supabase Auth, the Render API verifies JWTs, CORS is allowlisted, request bodies are limited, invoice totals are recomputed server-side, and the frontend builds as a static export.

The system is **not yet safe for production financial records** because the billing ledger, voucher sequence, and authenticated data-access model still have integrity gaps. The highest-risk issues are:

1. Monthly usage records are duplicated on every invoice save, use a hardcoded year (`2026`), and are not reconciled when invoices are edited.
2. Voucher numbers are still client-controlled in practice, the financial-year prefix never rolls over automatically, and sequence updates can drift or move backwards.
3. RLS grants every authenticated user full direct CRUD on all tables, so the browser can bypass the API validation that the architecture relies on.
4. LocalStorage/mock fallbacks can show fabricated clients/invoices and silently report success when remote writes fail.
5. `jspdf` and `next` have critical published advisories; `next` 14 is also end-of-life.

### Finding counts

| Severity | Count |
|---|---:|
| Critical | 5 |
| High | 8 |
| Medium | 12 |
| Low | 6 |

### Recommended release gate

Do not use this build for real invoices until **C-01 through C-04** and **H-01 through H-03** are fixed and covered by tests. Upgrading the vulnerable dependencies should be part of the same release.

## Verification Performed

| Check | Result |
|---|---|
| `pnpm typecheck` | Pass |
| `pnpm lint` | Pass, no warnings |
| `pnpm build` | Pass; `/` is 286 kB, First Load JS 374 kB |
| `pnpm build:server` | Pass; `server/dist/index.js` 22.55 KB |
| `pnpm audit --prod --json` | 0 info, 8 low, 28 moderate, 19 high, 5 critical |
| Automated tests | None found; no `test` script |

Earlier runtime smoke checks in this workstream also passed: unauthorized API request returned 401, CORS preflight returned 204, disallowed origin received no ACAO header, and `/health` returned 200 with `database: "unavailable"` when the database was unreachable. The 200-on-degraded behavior is itself a finding (H-06).

## Architecture and Trust Boundaries

```text
Browser (Cloudflare Pages static export)
  |-- Supabase Auth (email/password)
  |-- Render Hono API (Bearer JWT -> Supabase getUser)
  |     `-- Supabase service-role client (bypasses RLS)
  `-- Direct Supabase client (anon key; still present in the bundle)
        `-- RLS: authenticated users may SELECT/INSERT/UPDATE/DELETE everything
```

The intended boundary is "browser writes only through Render." The actual boundary is weaker: the anon key and a logged-in session can write directly to Supabase because RLS permits it. This is the main architectural inconsistency in the current design.

## Findings

### Critical

#### C-01 - Monthly usage ledger is duplicated and dated incorrectly

**Evidence**
- `app/page.tsx:76-96`: every single-invoice save creates a new usage ID with `Date.now()` and inserts a new record.
- `app/page.tsx:81-82`: `month` falls back to `'November'`; `year` is hardcoded to `2026`.
- `app/page.tsx:112-131`: batch saves repeat the same hardcoded year and create new records.
- `supabase/schema.sql:91-110`: `monthly_credit_usage` has no unique constraint on `(client_id, month, year)` or `invoice_id`.
- `server/src/routes/usage.ts:48-61`: the API accepts `total_credits` and `billed_amount` from the client and upserts them without recomputation.

**Impact**
- Saving the same invoice twice creates duplicate usage rows.
- Editing an invoice creates another usage row instead of updating the existing one.
- In 2027 and later, all usage is still recorded under 2026.
- Monthly history, totals, and billed/pending counts can be wrong.
- A caller can submit an arbitrary billed amount.

**Remediation**
- Derive `month` and `year` from `invoice.invoice_date`, never hardcode them.
- Add a unique constraint on `invoice_id` (or `(client_id, month, year)` where appropriate).
- Upsert usage by `invoice_id` and update it when an invoice is edited.
- Recompute `billed_amount` server-side from line items or credits and rate.
- Move invoice + usage + sequence updates into a database transaction/RPC.

#### C-02 - Voucher numbering can be bypassed, duplicated, or left in the wrong financial year

**Evidence**
- `server/src/routes/invoices.ts:47-49` passes client-provided `voucher_no` through to the upsert.
- `server/src/normalize.ts:47` preserves `input.voucher_no`.
- `supabase/schema.sql:171-173`: the trigger returns immediately when a voucher is supplied, so the atomic assignment path is skipped.
- `server/src/routes/settings.ts:33-42`: `current_voucher_seq` is accepted from the client.
- `app/page.tsx:70` and `app/page.tsx:106`: sequence is updated from stale client state with `+1` or `+batch.length`; this also runs when editing an existing invoice.
- `lib/piNumberUtils.ts:40-43`: an explicit year in the prefix is always respected, so `NRT/PI/26-27/` remains in use after April 2027.
- `lib/piNumberUtils.ts:62-77` and `83-106`: sequence search scans all invoices, not just the current prefix/FY.
- `components/BulkInvoiceGenerator.tsx:79-87` previews numbers for all rows, while `:254-260` generates numbers only for selected rows, so the displayed PI can differ from the saved PI.

**Impact**
- Duplicate voucher numbers cause a 409 and fail the whole batch.
- Sequence gaps, backwards movement, or reuse after settings changes.
- Invoices issued in the wrong financial year.
- Users can choose arbitrary voucher numbers, weakening auditability.

**Remediation**
- Ignore client-supplied `voucher_no` and `current_voucher_seq` for production writes.
- Assign vouchers only in the database, per prefix/FY, under an advisory lock.
- Return the assigned numbers to the client and use them for PDFs.
- Derive the FY prefix from the invoice date; do not keep an explicit year forever.
- Never increment the sequence when editing an existing invoice.
- Fix the bulk preview to use the selected-row count and refresh after save.

#### C-03 - RLS allows every authenticated user to bypass the API

**Evidence**
- `supabase/schema.sql:120-123`: `FOR ALL TO authenticated USING (true) WITH CHECK (true)` on all four tables.
- `supabase/migrations/0001_auth_rls.sql:33-40`: same policies.
- `README.md:66` says RLS replaces permissive policies, but the replacement still grants full CRUD to any authenticated user.
- `README.md:109` relies on manually disabling public sign-ups in the Supabase dashboard.
- `lib/supabase.ts` and `lib/db.ts` still include direct Supabase paths.

**Impact**
- Any authenticated user, or anyone who can sign up if public sign-up is not disabled, can read, alter, or delete all invoices, clients, settings, and usage directly through Supabase REST.
- This bypasses Zod validation, total recomputation, voucher rules, and the intended "service-role only" write path.
- A compromised user account is equivalent to full billing-database write access.

**Remediation**
- Remove browser write access: grant `SELECT` only, or no direct access at all, and route writes through the API.
- If browser reads are required, scope policies by user/tenant and make them read-only.
- Enforce disabled sign-ups in configuration and document it as a deployment requirement.
- Consider a role claim for admin-only writes and remove the direct Supabase client from production builds.

#### C-04 - LocalStorage/mock fallback can show fake records and lose real writes

**Evidence**
- `lib/db.ts:23-35`: missing localStorage keys are initialized with mock data.
- `lib/db.ts:118-130`, `203-216`, `269-288`: Supabase results are used only when `data.length > 0`; an intentionally empty table falls back to mock records.
- `lib/db.ts:69-77`, `148-157`, `171-180`, `234-243`, `257-266`, `305-337`: local state is written first and Supabase errors are swallowed with `console.warn`.
- `lib/mockData.ts:26-265` contains six sample clients, an invoice, and usage records with real-looking names, GSTINs, emails, and phone numbers.
- `app/page.tsx:43-58`: load failures are logged and the dashboard renders with empty/default data.

**Impact**
- A new or emptied database shows fabricated clients and invoices.
- A user can save a record, see success, and later lose it because the remote write failed.
- Deleted local records can reappear from mock data.
- Sample PII/financial data is shipped in the production bundle.

**Remediation**
- Return `[]` for empty tables; never use mock records as a fallback in production.
- Gate offline/mock mode behind an explicit development flag.
- Propagate remote write errors to the UI; do not report success after a swallowed failure.
- Remove sample PII from production data or clearly label it as demo-only.
- Prefer "API mode" as the only production path.

#### C-05 - Critical dependency advisories

**Evidence**
- `package.json:27`: `jspdf` resolves to 2.5.2.
- `package.json:30`: `next` resolves to 14.2.35.
- `pnpm audit --prod` reports 5 critical advisories:
  - jsPDF local file inclusion/path traversal (CVE-2025-68428, `<=3.0.4`).
  - jsPDF HTML injection in new-window paths (CVE-2026-31938, `<=4.2.0`).
  - Next.js unauthenticated RCE in the Image Optimization API with AVIF (`>=10.0.0 <15.5.24`).
  - Next.js unauthenticated RCE on Windows-hosted servers (CVE-2026-75604).
  - Next.js unauthenticated RCE in the Image Optimization API with SVG (`>=10.0.0 <=15.5.27`).

**Impact and exploitability**
- The current jsPDF code path uses only `new jsPDF`, `addImage`, `save`, and `output`; it does not call `html`, `addJS`, AcroForm, GIF, or BMP APIs, so the most severe jsPDF issues are not directly reachable today.
- The frontend is a static export, which removes most Next.js server runtime attack surface, but Next 14 is end-of-life and the dependency remains a supply-chain and future-maintenance risk.
- `dompurify` 2.5.9 is pulled in by jsPDF and has multiple low/moderate advisories.

**Remediation**
- Upgrade jsPDF to the latest patched 4.x release (`>=4.2.1`), and DOMPurify to a patched release (`>=3.4.17`).
- Upgrade Next.js to a supported release with the critical fixes (`>=15.5.28`, or the latest supported major) and re-test the static export.
- Upgrade the Next.js transitive PostCSS; `next 14.2.35` currently pulls PostCSS 8.4.31, which is affected by high-severity advisories.
- Add `pnpm audit --prod` and dependency update checks to CI.

### High

#### H-01 - GST state and tax-mode handling can produce non-compliant invoices

**Evidence**
- `lib/taxUtils.ts:8-33`: `INDIAN_STATES` is missing multiple states/UTs, including Arunachal Pradesh, Manipur, Meghalaya, Mizoram, Nagaland, Sikkim, Tripura, Ladakh, Lakshadweep, Puducherry, Andaman & Nicobar, and Dadra & Nagar Haveli and Daman & Diu.
- `lib/taxUtils.ts:35-40`: unknown state names silently return Madhya Pradesh code `23`.
- `components/SingleInvoiceGenerator.tsx:164-172`: changing the state dropdown updates tax mode, but `:420-425` allows manual state-code editing without recomputing it.
- `components/ClientManager.tsx:78-84` and `:300-305`: the same manual state-code inconsistency exists for clients.
- `components/BulkInvoiceGenerator.tsx:603-647`: users can manually choose CGST/SGST or IGST independently of the state code.
- `components/InvoiceTemplate.tsx:204-245`: tax labels are hardcoded to 9%/9% and 18%, even though the invoice object stores rates.
- `server/src/normalize.ts:30`: the server always uses default 9/18 rates.

**Impact**
- Wrong tax treatment for missing states and manually edited codes.
- Intra-state invoices can be issued with IGST, or vice versa.
- Custom rates would be displayed incorrectly.
- GSTIN/state-code mismatches are not detected.

**Remediation**
- Use the full GST state/UT list with codes.
- Derive tax mode from buyer/seller state codes and make the manual override explicit and validated.
- Validate GSTIN format and state-code prefix; reject unknown codes.
- Render actual `cgst_rate`/`sgst_rate`/`igst_rate` values in the template.
- Add server-side validation that `tax_mode` matches the state codes.

#### H-02 - Hardcoded dates, billing periods, and fabricated quantities

**Evidence**
- `components/SingleInvoiceGenerator.tsx:50-51`: defaults to `2026-11-02`.
- `components/SingleInvoiceGenerator.tsx:82-84`: default description is `TILL 31 OCT 2026` and due date is `2-Nov-26`.
- `components/BulkInvoiceGenerator.tsx:43-45`: same hardcoded dates.
- `components/BulkInvoiceGenerator.tsx:52-66`: default credits are fabricated from the client name/index (`756` for DERMATOLOGY, otherwise `1000 + index * 500`).
- `components/BulkInvoiceGenerator.tsx:310`: billing month is hardcoded to `October 2026`.
- `app/page.tsx:171-173`: invoices generated from usage hardcode `TILL 31 OCT 2026` and `2-Nov-26`.
- `app/page.tsx:81` and `:116`: month fallback is `November`.
- `components/MonthlyHistory.tsx:41-42`: default month/year are `October 2026`.
- `components/MonthlyHistory.tsx:168`: year selector is limited to 2025-2027.

**Impact**
- New invoices in 2027+ still show 2026 dates and periods.
- Users can generate invoices with invented credit quantities if they do not review the table.
- Historical filtering becomes unusable outside the hardcoded range.

**Remediation**
- Default invoice date to today.
- Derive billing period from a selected month/year and format it consistently.
- Remove fabricated quantities; require explicit user input or CSV data.
- Generate years dynamically and auto-select the current month.
- Remove all hardcoded billing-period strings.

#### H-03 - Server accepts client-controlled financial fields, IDs, and timestamps

**Evidence**
- `server/src/schemas.ts:18-44`: invoice `id`, `voucher_no`, `created_at`, and `status` are client-supplied.
- `server/src/schemas.ts:62-81`: usage `billed_amount`, `total_credits`, `invoice_id`, and `updated_at` are client-supplied.
- `server/src/schemas.ts:83-104`: `current_voucher_seq` is client-supplied.
- `server/src/normalize.ts:32-53`: spreads the parsed input into the persisted invoice.
- `server/src/routes/settings.ts:33-42`: persists the client sequence.
- `server/src/routes/usage.ts:48-61`: persists client totals and timestamps.
- `server/src/routes/clients.ts:36-40`: accepts client IDs and timestamps.

**Impact**
- A caller can backdate invoices, overwrite records by ID, set arbitrary sequence values, or submit a billed amount that does not match the invoice.
- Audit trails and financial reports can be manipulated.

**Remediation**
- Server owns `id`, `created_at`, `updated_at`, `voucher_no`, and sequence values.
- Recompute usage totals from invoice/credits.
- Whitelist fields explicitly instead of spreading input.
- Reject client-supplied protected fields or ignore them with a warning.
- Add role checks if multiple user types are introduced.

#### H-04 - Loose Zod schemas and weak error mapping

**Evidence**
- `server/src/schemas.ts:5`, `:18`, `:46`, `:62`, `:83`: every top-level schema uses `z.looseObject`.
- Unknown keys are spread into Supabase writes; PostgREST then rejects unknown columns.
- `server/src/errors.ts:24-25`: most database errors become a generic 500.
- `server/src/schemas.ts:22-25`: `invoice_date` only checks `YYYY-MM-DD`; invalid calendar dates pass validation.
- State codes, GSTIN, IFSC, account numbers, and pincodes are not validated.

**Impact**
- Malformed requests produce 500s instead of actionable 400s.
- Unknown fields can cause confusing failures or accidental writes.
- Invalid dates and tax identifiers reach the database.

**Remediation**
- Use `.strict()` or `.strip()` and explicitly whitelist persisted fields.
- Validate real dates, state codes, GSTIN checksum, IFSC, and pincode formats.
- Map PostgREST/Postgres errors (`22P02`, `23514`, `PGRST204`) to 400 responses.
- Return field-level validation issues to the UI.

#### H-05 - Editing an invoice resets status/timestamps and drops billing month

**Evidence**
- `components/SingleInvoiceGenerator.tsx:191-254`: the constructed `liveInvoice` always sets `status: 'Sent'` and `created_at: new Date().toISOString()`.
- The same object does not include `billing_month`.
- `components/SingleInvoiceGenerator.tsx:97-118` loads an existing invoice, but the saved object does not preserve `status`, `created_at`, or `billing_month`.
- `app/page.tsx:66-96`: every save also creates a new usage record.

**Impact**
- Editing a Paid or Cancelled invoice silently changes it to Sent.
- Original creation time is lost.
- Billing month is lost, so usage falls back to November.
- Usage duplicates increase with each edit.

**Remediation**
- Preserve `status`, `created_at`, and `billing_month` when editing.
- Use separate create and update paths.
- Update the linked usage record instead of inserting a new one.
- Add an audit log for status changes.

#### H-06 - Auth/API calls have no timeouts or rate limiting; health is misleading

**Evidence**
- `server/src/auth.ts:25`: `supabaseAdmin.auth.getUser(token)` is called on every request with no timeout.
- `lib/api.ts:37`: `fetch` has no `AbortController`/timeout.
- `server/src/index.ts` has no rate-limit middleware.
- `server/src/routes/health.ts:21-31`: returns HTTP 200 with `status: "degraded"` when the database is unavailable.
- `components/AuthGate.tsx:34-41`: initial `getUser()` has no timeout.

**Impact**
- A slow or unavailable Supabase can hang API requests and the login screen.
- An authenticated caller can hammer the API without throttling.
- Render's health check sees 200 while the database is down, so the service is not marked unhealthy.

**Remediation**
- Add timeouts and abort signals to auth and API calls.
- Return 503 from `/health` when the database is unavailable.
- Add per-IP and per-user rate limits, especially for writes.
- Consider caching JWKS/using local JWT verification to avoid a network call per request.

#### H-07 - Frontend failures are silent

**Evidence**
- `app/page.tsx:54-58`: load errors are logged, then the UI renders empty/default data.
- `components/SingleInvoiceGenerator.tsx:312-326`: save errors are caught and only logged.
- `components/BulkInvoiceGenerator.tsx:318-325`: batch errors show a generic alert but lose details.
- `components/ClientManager.tsx:105-107` and `:237-240`: save/delete errors are not handled or awaited.
- `components/MonthlyHistory.tsx:106-124`: edit save errors are unhandled.
- `components/SettingsModal.tsx:57-68`: settings save errors are only logged.

**Impact**
- Users can believe an invoice or client was saved when it was not.
- API outages look like empty data rather than a service problem.
- Partial writes are invisible.

**Remediation**
- Add explicit loading, error, and retry states.
- Surface `ApiError` messages and field issues.
- Disable actions while pending and keep the form open on failure.
- Add a global toast/error boundary.

#### H-08 - PDF export is image-only, unpaginated, and can clip tall invoices

**Evidence**
- `lib/pdfGenerator.ts:15-36` and `:48-66`: render the DOM to a JPEG image and place it on one A4 page.
- `scale: 2.5` / `2.2` increases memory use.
- No page splitting or overflow handling.
- `components/InvoiceTemplate.tsx:201` adds a fixed-height spacer row, which can make the content taller than one page.
- Errors return `null` with only a console message.

**Impact**
- Multi-line or long invoices can be clipped or shrunk to unreadable sizes.
- PDFs are not searchable/vector and are lower quality.
- Large batch ZIP generation can freeze the browser or exhaust memory.
- Failed exports are not reported to the user.

**Remediation**
- Use jsPDF text/vector rendering for invoices, or paginate the canvas across A4 pages.
- Fit content to page height and detect overflow.
- Lower render scale or move generation to a Web Worker.
- Show an error toast and allow retry.
- Add a maximum batch size and progress/cancel controls.

### Medium

#### M-01 - No automated tests

There is no test script and no test files. Financial calculations, voucher assignment, GST rules, API validation, and usage reconciliation need unit/integration tests before production.

#### M-02 - Database setup is not idempotent and the UI help text is stale

- `supabase/schema.sql:120-123` creates policies without dropping existing ones, so rerunning the script fails if policies already exist.
- `public/schema.sql` is byte-identical and is copied by `components/SettingsModal.tsx:82-93`.
- `components/SettingsModal.tsx:497` says the script creates "permissive RLS policies", which is no longer true and is confusing.
- `README.md:107-109` separates new-project schema setup from existing-project migrations, but the UI does not.

**Remediation:** make schema setup idempotent (`DROP POLICY IF EXISTS` before create, or use `DO` blocks), update the UI text, and show separate instructions for new vs existing projects.

#### M-03 - No pagination or bounded batch size

- `server/src/routes/invoices.ts:10-18`, `clients.ts:9-14`, and `usage.ts:9-26` return the full table.
- Batch endpoints accept arrays up to the 1 MB body limit with no count cap.
- Frontend tables render all records.

**Remediation:** add cursor/limit pagination, a maximum batch size, and virtualized or paginated tables.

#### M-04 - Missing Content-Security-Policy

`public/_headers` sets useful headers (`nosniff`, frame options, HSTS, Permissions-Policy) but no CSP. Given the Supabase session in browser storage and user-entered invoice data, add a restrictive CSP and test the static export.

#### M-05 - Monthly history archive and edit behavior are inconsistent

- `components/MonthlyHistory.tsx:71-78`: invoice archive ignores the selected month/year.
- `components/MonthlyHistory.tsx:168`: years are limited to 2025-2027.
- `components/MonthlyHistory.tsx:106-124`: editing a billed usage record updates only the usage row, not the linked invoice.
- `components/MonthlyHistory.tsx:353-360`: "Bill Now" creates a draft with hardcoded description/due date and no billing month.

**Remediation:** filter invoices by the same period, derive year options dynamically, reconcile edits with the invoice, and generate drafts from the selected period.

#### M-06 - Bulk generation preview and CSV validation are unsafe

- `components/BulkInvoiceGenerator.tsx:79-87` previews PI numbers for all rows; `:254-260` generates for selected rows only, so the displayed number can differ.
- `:196-224` accepts arbitrary CSV values, invalid state codes, and invalid tax modes; unknown values silently fall back.
- `:346` waits a fixed 200 ms for a React render before capturing the PDF, which is race-prone.
- `:52-66` pre-fills fabricated quantities.
- No maximum row count.

**Remediation:** preview selected rows, validate CSV headers/types/states/tax modes, wait for a render signal instead of a timer, require quantities, and cap batch size.

#### M-07 - Client manager gaps

- `components/ClientManager.tsx:45-46` defines email/phone state, but the form has no email/phone inputs.
- `:300-305` allows editing state code without recomputing tax mode.
- `:105-107` and `:237-240` do not handle save/delete failures.
- No GSTIN/state-code validation or duplicate-name detection.

**Remediation:** add the missing fields, validate identifiers, derive tax mode, and surface errors.

#### M-08 - Invoice template formatting and compliance details

- `components/InvoiceTemplate.tsx:21-22` and `:186-195` display amounts/quantities with four decimals; tax invoices normally use two decimals for currency.
- `:204-245` hardcodes tax labels at 9%/9% and 18%.
- No page-break handling.
- No GSTIN/state-code consistency warning.

**Remediation:** use two decimals for currency, actual tax rates in labels, pagination, and validation warnings.

#### M-09 - Connection badge and auth UX are misleading

- `app/page.tsx:31-41` checks `company_settings` directly through Supabase, not the Render API.
- `components/Navbar.tsx:103-108` labels any failed direct check as "Local Storage Mode", even when the API is working.
- `components/AuthGate.tsx:19-25` does not warn when the API URL is missing but Supabase is configured.
- `components/AuthGate.tsx:34-41` can hang on `getUser()`.

**Remediation:** derive connection status from `/health`, show API and database status separately, and add a configuration error for a missing API URL in production.

#### M-10 - Server configuration permits insecure values

- `server/src/config.ts:13` accepts any URL for `SUPABASE_URL`, including plain HTTP.
- `server/src/config.ts:42` allows `AUTH_REQUIRED=false` in production.
- `server/src/index.ts:23-27` returns the first allowed origin when no Origin header is present.
- `server/src/routes/health.ts:24-31` exposes version and auth configuration publicly.

**Remediation:** require HTTPS in production, fail closed if auth is disabled in production, and keep health output minimal.

#### M-11 - Date, currency, and CSV edge cases

- `lib/taxUtils.ts:106-118` parses date-only strings in local time, which can shift the day in negative timezones.
- `lib/numberToWords.ts:39-43` produces incorrect words for amounts at or above 1,000 crore.
- CSV exports do not guard against formula injection (cells beginning with `=`, `+`, `-`, `@`).

**Remediation:** use UTC-safe date parsing/formatting, add a large-number test, and escape formula-leading CSV cells.

#### M-12 - Dead code, legacy routes, and bundle weight

- `server/legacy-next-api/` contains unused legacy routes; they are excluded from `tsconfig` and not deployed.
- `lib/db.ts:80-115` contains unused voucher-preview methods that mutate settings.
- `lib/mockData.ts:2` imports `numberToIndianWords` without using it.
- `PapaParse` and `JSZip` are statically imported by the bulk component, contributing to the 374 kB first load.
- No dynamic imports for PDF/bulk features.

**Remediation:** delete legacy code, remove unused imports/methods, and lazy-load bulk/PDF modules.

### Low

#### L-01 - Accessibility gaps

Navigation buttons do not expose `aria-current`; icon-only buttons need accessible labels; form labels are not consistently associated with inputs.

#### L-02 - `any` and weak typing

`Navbar.tsx` uses `any` for icons; several handlers use `any` for field values; `InvoiceTemplate.tsx` uses `any` for errors/values. Prefer precise types.

#### L-03 - Console logging

Production code logs errors and configuration details to the browser console. Keep diagnostic logs behind a debug flag and avoid logging sensitive data.

#### L-04 - `start`/`deploy` scripts use `npx`

`package.json:8` and `:14` use `npx --yes` to fetch packages at runtime. Pin local dev dependencies for reproducible builds.

#### L-05 - README encoding is corrupted

`README.md` contains mojibake at lines 7, 23, 56, 71, and 146-181 (`ðŸŒŸ`, `â‚¹`, `â€“`, box-drawing characters). Git also reports the file as binary (`Bin 6488 -> 9472 bytes`), which makes diffs unreadable. Re-save the file as UTF-8 without BOM and verify the diff.

#### L-06 - Documentation claims do not match the UI

`README.md:44` advertises "Print All", but the bulk UI only offers ZIP download and per-invoice print. `README.md:56` advertises 2025-2027 filtering, which is a hardcoded limitation rather than a feature. Update the docs after fixing the behavior.

## Positive Controls Worth Keeping

- Supabase Auth gate in `components/AuthGate.tsx` and Bearer-token verification in `server/src/auth.ts`.
- Service-role key is server-only in `server/src/supabase.ts`.
- CORS allowlist and 1 MB body limit in `server/src/index.ts`.
- Server-side invoice total and amount-in-words recomputation in `server/src/normalize.ts`.
- Atomic voucher trigger when `voucher_no` is omitted in `supabase/schema.sql:161-203`.
- Authenticated-only RLS (though it needs to be narrowed, see C-03).
- Security headers in `public/_headers` and static export in `next.config.js`.
- Clean typecheck, lint, frontend build, and server build.

## Prioritized Remediation Plan

### Phase 1 - Before any real billing

1. Fix usage reconciliation: derive month/year from invoice date, upsert by invoice ID, add unique constraints, recompute totals server-side.
2. Make voucher assignment server-only, per-prefix/FY, and transactional; ignore client `voucher_no` and `current_voucher_seq`.
3. Narrow RLS to read-only or remove direct browser writes; enforce disabled sign-ups; route all writes through the API.
4. Remove production mock/local fallbacks and silent write failures.
5. Upgrade jsPDF, Next.js, PostCSS, and DOMPurify; rerun `pnpm audit`.
6. Fix GST state list, tax-mode derivation, and state/GSTIN validation.
7. Remove hardcoded dates, billing periods, and fabricated quantities.
8. Add tests for totals, voucher sequences, usage reconciliation, and API validation.

### Phase 2 - Hardening

1. Add API timeouts, rate limits, and a 503 degraded health response.
2. Add user-visible error/loading/retry states.
3. Make schema setup idempotent and fix Settings/README guidance.
4. Add CSP and complete security headers.
5. Add pagination and batch limits.
6. Fix PDF pagination/quality and add export error handling.
7. Fix Monthly History filtering/reconciliation and bulk preview mismatch.

### Phase 3 - Quality

1. Remove legacy routes and dead code; lazy-load bulk/PDF modules.
2. Improve accessibility and typing.
3. Fix README encoding and stale claims.
4. Add CI checks for typecheck, lint, build, tests, and dependency audit.

## Audit Limitations

- No live Supabase project, Render deployment, or production database was available.
- No browser-based dynamic testing, penetration testing, or load testing was performed.
- The dependency audit reflects the registry data available on 2026-11-19; re-run it during remediation.
- Findings are based on the current working tree, including uncommitted changes.
