# HubConst web

HubConst ("Build Better. Manage Smarter.") as a hosted web app: static site on Vercel, data, logins and files on Supabase.

- `public/` is what Vercel serves. `public/index.html` is generated: run `node build.mjs <path-to-construction-app>` to copy the app in and wire up the Supabase runtime.
- `public/hc-supa.js` provides the storage, user, file and download APIs the app uses, on top of Supabase.
- `public/config.js` holds the Supabase project URL and anon (public) key.
- `supabase/schema.sql` creates the tables, access rules (Owner / Admin / Project team / Viewer) and the private file bucket. Safe to run again.
- `supabase/bidding.sql` adds bidder links: `public/bid.html` (served at `/bid?t=<token>`) shows one shared bid package's details and files to invited bidders with no account, and records Interested / Not interested in the package's bidder list. Run it once in the Supabase SQL Editor after `schema.sql`.
