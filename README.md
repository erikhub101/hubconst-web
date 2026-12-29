# HubConst web

HubConst ("Build Better. Manage Smarter.") as a hosted web app: static site on Vercel, data, logins and files on Supabase.

- `public/` is what Vercel serves. `public/index.html` is generated: run `node build.mjs <path-to-construction-app>` to copy the app in and wire up the Supabase runtime.
- `public/hc-supa.js` provides the storage, user, file and download APIs the app uses, on top of Supabase.
- `public/config.js` holds the Supabase project URL and anon (public) key.
- `supabase/schema.sql` creates the tables, access rules (Owner / Admin / Project team / Viewer) and the private file bucket. Safe to run again.
- `supabase/bidding.sql` adds bidder links: `public/bid.html` (served at `/bid?t=<token>`) shows one shared bid package's details and files to invited bidders with no account, and records Interested / Not interested in the package's bidder list. Run it once in the Supabase SQL Editor after `schema.sql`.

## Email from HubConst (bid invitations, addenda, reminders, RFIs)
- `api/send-mail.js`: signed-in Admin / Project team send email through Resend. From `MAIL_FROM` (default notifications@hubconst.com), Reply-To = the sender. Bidders always go as BCC.
- `api/bid-reminders.js`: daily Vercel Cron (12:00 UTC) emails bid reminders that are due, for bid packages whose invitations were sent with "Send now".
- Vercel environment variables (Settings > Environment Variables, never in the repo): `RESEND_API_KEY`, `SUPABASE_SECRET_KEY` (Supabase > Project Settings > API Keys > Secret key), `CRON_SECRET` (any long random text). Optional: `MAIL_FROM`, `REMINDER_TZ` (default America/Chicago).

## Sign-in photo
`public/signin-photo.jpg`: construction crew on a deck, from Unsplash (photo-1541888946425-d81bb19240f5), free for commercial use under the Unsplash License (https://unsplash.com/license). Shown on desktop sign-in only (900px wide and up).
