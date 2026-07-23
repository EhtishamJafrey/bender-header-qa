# bender-header-qa — GitHub Actions runner

This repo runs the Header QA Playwright audit for [Bender](https://bender-qa.lovable.app).
Bender dispatches the `header-qa` workflow; the runner audits each URL and posts
per-site results back to the `header-qa-callback` edge function.

## Setup

1. Create a **new GitHub repository** `trafilea/bender-header-qa` (private).
2. Copy these two files into it:
   - `.github/workflows/header-qa.yml`
   - `runner.mjs`
3. In **Settings → Secrets and variables → Actions**, add these repository secrets:

| Secret | Value |
| --- | --- |
| `LOVABLE_API_KEY` | Lovable AI Gateway key (same one Bender uses) |
| `HEADER_QA_CALLBACK_URL` | Your Bender `header-qa-callback` edge function URL (copy from Bender → Functions / Edge Functions) |
| `HEADER_QA_CALLBACK_TOKEN` | Value of the `HEADER_QA_CALLBACK_TOKEN` secret stored in Bender |

4. The fine-grained PAT (`GITHUB_FINE_GRAINED_PERSONAL_ACCESS_TOKEN`) is stored on
   the Bender side and needs **Actions: read/write** + **Metadata: read** on this repo.

## How it works

1. Bender's `run-qa-run` edge function inserts rows in `header_qa_runs` +
    `header_qa_run_sites`, then calls `POST /repos/trafilea/bender-header-qa/actions/workflows/header-qa.yml/dispatches`
    with inputs `run_id` and `sites_json` (a JSON array of `{ site_id, url }`).
2. This workflow installs Playwright + Chromium, runs `runner.mjs`, which for
    each site: launches Chromium, drives desktop + mobile flows using the store
    selectors in `header_store_kb`, uploads screenshots to Supabase Storage
    **through the callback edge function**, calls the Lovable AI Gateway (Gemini)
    for the QA verdict, and POSTs the result back to `header-qa-callback` with header `x-callback-token`.
3. When the job finishes, the workflow POSTs `run_done` (or `run_failed`) so
    Bender flips the run status.

## Security note

The runner never sees the Supabase service-role key. All storage uploads happen
inside the Lovable Cloud edge function, so the key stays inside Lovable Cloud.

