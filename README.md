# MinMax Tracker

Mobile-first PWA workout tracker for the Min-Max Program.

## v15 "logbook"
The Train screen is now a paper-logbook: the whole day as one checklist.
- every exercise of the day visible as a card with status (number → ✓) and a one-line summary
  (logged sets, or "Last 57.5×8 · 57.5×7", or the plan "2 × 6-8")
- tap a card to expand set entry; the first unfinished exercise auto-expands
- jump to any exercise directly — no more prev/next arrows
- day title, mini week stepper, day chips and progress live in one compact header card
Carried over from v14:
- compact Train screen: week + days + progress in one control bar
- last-time values shown as placeholders in every set; tap the set number to autofill them
- built-in rest timer parsed from the program's rest range (vibrates when done)
- "Last time" summary line under the target
- disciplined type scale (500/700/800), icon bottom nav, unified radii and spacing
- RIR fields toggle in Settings

Backend behavior unchanged from v13:
- local-first saves with pending upsert queue
- confirmed delete modal with local immediate removal
- Supabase soft-delete through `deleted_at`
- one sync sequence: pending deletes, pending upserts, cloud pull, merge by `updated_at`
- versioned service-worker cache with network-first app assets

## Supabase
Run `database/supabase_full_setup.sql` in the Supabase SQL editor. The app uses the browser
publishable key with RLS policies based on `auth.uid()`. No schema changes are needed for v14.
