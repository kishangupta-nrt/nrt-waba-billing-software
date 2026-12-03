# WABA Billing System - Audit Fix Report

**Report date:** 2026-11-20  
**Repository:** `D:\wababillingsystem`  
**Source audit:** `AUDIT_REPORT.md` (2026-11-19)  
**Scope:** Remediation verification for all Critical, High, Medium, and Low findings, plus build, test, and dependency checks.

## Result

All 31 code-level findings from `AUDIT_REPORT.md` are addressed in the working tree. No Critical or High code finding remains open.

Production use is still gated on deploying the schema/migrations and running a live smoke test. No live Supabase project or Render deployment was available for this verification.

| Severity | Total | Fixed | Partial/operational |
|---|---:|---:|---:|
| Critical | 5 | 5 | 0 |
| High | 8 | 8 | 0 |
| Medium | 12 | 12 | 0 |
| Low | 6 | 6 | 0 |

## Verification

| Check | Result |
|---|---|
| `pnpm typecheck` | Pass |
| `pnpm lint` | Pass, no warnings or errors |
| `pnpm test` | Pass, 19 tests |
| `pnpm build` | Pass, static export; `/` 104 kB, First Load JS 208 kB |
| `pnpm build:server` | Pass; `server/dist/index.js` 43.67 KB |
| `pnpm audit --prod` | No known vulnerabilities (111 dependencies) |
| Schema copies | `supabase/schema.sql` and `public/schema.sql` SHA256 identical |

## Critical findings

### C-01 - Monthly usage ledger duplicated and dated incorrectly - Fixed

- Invoice create/update now writes exactly one linked usage row through database triggers.
- `monthly_credit_usage.invoice_id` is unique; duplicate rows are removed during schema setup.
- Pending manual rows for the same client/month are converted instead of duplicated.
- `billed_amount` is recomputed server-side from credits, rate, and tax mode.
- Month/year come from a valid `billing_month` ("Month YYYY"), otherwise from `invoice_date`.
- Decision: prefer `billing_month` because it represents the service period users see in monthly history; issue date remains the fallback and still drives the voucher financial year.

### C-02 - Voucher numbering bypassed, duplicated, or in the wrong FY - Fixed

- Client-supplied `voucher_no` is ignored on insert and cleared when an edit changes FY.
- `current_voucher_seq` is stripped from settings writes; the database owns the sequence.
- Assignment runs in a `BEFORE INSERT OR UPDATE` trigger under an advisory lock, per prefix/FY.
- Financial year is derived from `invoice_date`; pinned year suffixes are stripped from the configured prefix.
- Assigned numbers are returned and used by single, batch, preview, and PDF flows.
- Bulk preview now numbers only selected rows and refreshes saved rows with server vouchers.

### C-03 - RLS allowed every authenticated user to bypass the API - Fixed

- `supabase/schema.sql`, `0001_auth_rls.sql`, and `0004_integrity_hardening.sql` now create SELECT-only policies for authenticated users.
- Direct browser INSERT/UPDATE/DELETE is no longer authorized.
- The API uses the server-only secret/service-role key for writes.
- Production is API-only; README documents disabling public sign-ups.

### C-04 - LocalStorage/mock fallback showed fake records - Fixed

- Sample clients, invoices, and usage records were removed.
- Empty API results return empty arrays; no mock fallback.
- Production without `NEXT_PUBLIC_API_URL` fails with an explicit configuration error.
- LocalStorage is available only in development and only when the API URL is empty.
- Remote errors propagate to the UI instead of being swallowed.

### C-05 - Critical dependency advisories - Fixed

- `next` upgraded to `15.5.29`.
- `jspdf` upgraded to `4.2.1`; its `dompurify` transitive dependency resolves to `3.4.18`.
- `postcss` forced to `8.5.33` via `pnpm.overrides`, removing the vulnerable Next transitive copy.
- Frontend and server builds pass after the upgrades.
- `pnpm audit --prod` reports zero vulnerabilities.

## High findings

### H-01 - GST state and tax-mode handling - Fixed

- Full GST state/UT list and codes are present.
- Unknown states no longer silently map to code 23.
- Tax mode is derived from buyer/seller state codes in single, client, and bulk flows.
- GSTIN checksum and state-code prefix are validated; ClientManager surfaces errors.
- Server rejects tax modes inconsistent with state codes.
- Invoice template renders actual CGST/SGST/IGST rates.

### H-02 - Hardcoded dates, periods, and quantities - Fixed

- Invoice date defaults to today; billing month defaults to the current month.
- Billing-period descriptions are generated from the selected month/year.
- Bulk credit quantities start at zero and require input or CSV values.
- Month/year selectors are generated dynamically.
- Hardcoded 2026/October examples were removed from defaults and active placeholders.

### H-03 - Client-controlled financial fields, IDs, timestamps - Fixed

- Server generates invoice/client IDs; unknown or client-supplied IDs are ignored.
- `created_at` and `updated_at` are server-owned.
- `voucher_no`, sequence, subtotal, tax totals, round-off, total, and amount in words are server/DB-owned.
- Settings writes whitelist fields and strip client sequence values.
- Usage writes recompute billed amounts and timestamps.

### H-04 - Loose schemas and weak error mapping - Fixed

- Zod schemas strip unknown keys and validate persisted fields.
- Calendar dates are validated, not only the `YYYY-MM-DD` shape.
- State codes, GSTIN, IFSC, PAN, email, phone, and numeric ranges are validated.
- Postgres/PostgREST errors map to actionable 400/409 responses.
- Field issues are returned to the UI where applicable.

### H-05 - Edits reset status/timestamps and drop billing month - Fixed

- Existing status, creation timestamp, and billing month are preserved when editing.
- Create and update use separate API paths.
- Invoice edits update the linked usage row through the database trigger.
- Billed usage rows cannot be edited directly from history; users are directed to edit the invoice.

### H-06 - Timeouts, rate limiting, misleading health - Fixed

- Auth verification has an 8-second timeout and returns 503 on auth infrastructure failure.
- Frontend API requests use a 20-second abort timeout; auth initialization is guarded.
- In-memory per-IP/per-user rate limits apply to API routes.
- `/health` returns 503 when the database is unavailable.
- `/health` exposes only status, database state, and timestamp.

### H-07 - Silent frontend failures - Fixed

- Dashboard load, invoice save/update, batch save, client save/delete, usage edit, settings save, and PDF/ZIP export surface errors.
- Actions disable while pending; forms stay open on failure.
- AuthGate and connection status distinguish misconfiguration from offline/degraded states.

### H-08 - PDF export clipped tall invoices - Fixed

- Canvas rendering is paginated across A4 pages with overflow slicing.
- Render scale is reduced and page boundaries are clamped.
- Export failures throw and are shown to the user.
- Batch size is capped at 100 with progress and per-invoice failure reporting.

## Medium findings

### M-01 - No automated tests - Fixed

`tests/billing.test.ts` covers totals, CGST/SGST/IGST, custom rates, GSTIN checksum/state mismatch, IFSC, financial-year boundaries, voucher sequence isolation, Indian words including large amounts, leap years, billing period labels, CSV sanitization, and server normalization/tamper rejection. Current suite: 19 tests.

### M-02 - Non-idempotent schema and stale UI text - Fixed

- Schema uses `IF NOT EXISTS`, drops/recreates policies and triggers, and is safe to rerun.
- Settings modal describes the actual SELECT-only RLS, voucher triggers, and invoice-to-usage sync.
- README separates new-project schema setup from existing-project migrations.

### M-03 - No pagination or bounded batches - Fixed

- Invoices, clients, and usage support `limit`/`offset` with a 500-row maximum per page.
- Client API loads all pages instead of truncating at the first page.
- Batch writes are capped at 100 server-side and in the bulk UI.

### M-04 - Missing CSP - Fixed

`public/_headers` now includes a restrictive CSP plus `Cross-Origin-Resource-Policy`, `X-XSS-Protection: 0`, and the existing security headers.

### M-05 - Monthly history filtering and edits - Fixed

- Invoice archives are filtered by the selected month/year.
- Year options are generated dynamically.
- Billed usage edits are blocked in favor of editing the linked invoice.
- "Bill Now" drafts use the usage period, today's date, and the selected billing month.

### M-06 - Bulk preview and CSV validation - Fixed

- Preview numbers only selected rows and saved rows show database-assigned numbers.
- CSV headers/types, state codes, GSTIN, tax mode, credits, and rates are validated.
- Invalid rows block generation.
- Batch size is capped at 100.
- Minor note: PDF rendering waits 50 ms plus `document.fonts.ready` rather than a formal render callback.

### M-07 - Client manager gaps - Fixed

- Email and phone inputs and display were added and validated.
- State changes re-derive tax mode.
- Save/delete errors are awaited and surfaced.
- GSTIN validation and server-side duplicate-name checks are enforced.

### M-08 - Invoice template formatting and compliance - Fixed

- Currency amounts use two decimals; unit rates remain four decimals.
- Tax labels use stored CGST/SGST/IGST rates.
- Rows use `break-inside-avoid`; PDF output is paginated.
- GSTIN/state consistency is validated before save.

### M-09 - Connection badge and auth UX - Fixed

- Connection status comes from the API `/health` endpoint.
- Detail text distinguishes API status and database status.
- Missing API configuration produces an explicit load error.
- Auth initialization is guarded against hanging.

### M-10 - Insecure server configuration - Fixed

- HTTPS is required for `SUPABASE_URL` in production.
- `AUTH_REQUIRED=false` is ignored in production.
- CORS returns no allowed origin when an Origin header is absent.
- Health output is minimal.

### M-11 - Date, currency, and CSV edge cases - Fixed

- Date-only values are parsed and formatted in UTC.
- Large-amount tests cover values above 1,000 crore.
- CSV exports prefix formula-leading cells with an apostrophe.

### M-12 - Dead code, legacy routes, bundle weight - Fixed

- `server/legacy-next-api` was deleted.
- Unused voucher-preview methods and unused imports were removed.
- Bulk generator, PDF library, PapaParse, and JSZip load through dynamic imports; the initial route is 104 kB.

## Low findings

### L-01 - Accessibility gaps - Fixed

Navigation exposes `aria-current`; icon-only controls have labels; form inputs are associated with labels.

### L-02 - `any` and weak typing - Fixed

No `any`, `as any`, or `<any>` remains in application, library, server, or component code.

### L-03 - Console logging - Fixed

Browser logging is limited to a development-only Supabase initialization warning. Server console output is restricted to startup and operational errors; no secrets are logged.

### L-04 - `npx` in scripts - Fixed

Runtime scripts use local dependencies: `serve out`, `wrangler pages deploy`, Hono, tsup, and Vitest. No runtime `npx` fetch remains.

### L-05 - README encoding - Fixed

README was rewritten as UTF-8 without mojibake. Source files use valid UTF-8 characters; occasional odd console glyphs are a PowerShell rendering issue, not file corruption.

### L-06 - Documentation mismatches - Fixed

README features now match the UI: ZIP download and per-invoice print, dynamic month/year filtering, and no "Print All" or 2025-2027 claim.

## Deployment actions still required

1. Apply `supabase/schema.sql` to a new project, or migrations `0001`-`0004` in order to an existing project.
2. Disable public sign-ups in Supabase and create operator users from the dashboard.
3. Set Render secrets: `SUPABASE_URL`, `SUPABASE_SECRET_KEY` (or `SUPABASE_SERVICE_ROLE_KEY`), `CORS_ALLOWED_ORIGINS`, `AUTH_REQUIRED=true`.
4. Set Cloudflare Pages variables: `NEXT_PUBLIC_API_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `NEXT_PUBLIC_AUTH_ENABLED=true`.
5. Smoke-test with two authenticated users: API reads/writes work, direct Supabase writes are denied, voucher assignment is sequential per FY, and invoice edits do not duplicate usage rows.
6. Run browser DAST and load testing; rate limiting is in-memory and per-instance, so a multi-instance deployment needs a shared store.
7. Client voucher numbers before save are previews only; the database-assigned number is authoritative and is shown after save.

## Conclusion

The release gate in `AUDIT_REPORT.md` is satisfied at the code level: C-01 through C-04 and H-01 through H-03 are fixed, and the remaining findings are addressed or have documented low-risk residuals. Proceed to staged deployment only after applying the database changes and completing the live smoke test.
