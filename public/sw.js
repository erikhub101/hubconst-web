/* HubConst service worker: serves /_blob/<id> files from private Supabase Storage with the signed-in user's token. */
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
async function auth() {
  const c = await caches.open('hc-auth');
  const r = await c.match('/__hc_auth');
  return r ? r.json() : null;
}
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== self.location.origin || e.request.method !== 'GET') return;
  const m = u.pathname.match(/^\/_blob\/([A-Za-z0-9_-]+)$/);
  if (!m) return;
  e.respondWith((async () => {
    const a = await auth();
    if (!a || !a.token) return new Response('Sign in to view this file', { status: 401 });
    const r = await fetch(`${a.url}/storage/v1/object/authenticated/assets/${a.org}/${m[1]}`, { headers: { Authorization: 'Bearer ' + a.token, apikey: a.key } });
    if (!r.ok) return new Response('File not found', { status: r.status === 400 ? 404 : r.status });
    return new Response(r.body, { status: 200, headers: { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'private, max-age=3600' } });
  })());
});
