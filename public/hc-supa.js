/* HubConst web runtime: provides the claude.use('db'|'user'|'assets'|'downloads') API the app
   was written against, backed by Supabase (Postgres + Auth + Storage + Realtime). */
(() => {
  'use strict';
  const CFG = window.HC_CONFIG || {};
  const hasCfg = /^https:\/\//.test(CFG.url || '') && CFG.anonKey;
  const sb = hasCfg ? supabase.createClient(CFG.url, CFG.anonKey, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } }) : null;
  window.hcSupabase = sb;
  // Email sent by HubConst itself (Vercel function api/send-mail; turned on when RESEND_API_KEY is set in Vercel)
  window.hcMail = {
    on: false,
    async send(m) {
      const { data: { session } } = await sb.auth.getSession();
      if (!session || !ctx) throw new Error('Sign in again to send email');
      const r = await fetch('/api/send-mail', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + session.access_token }, body: JSON.stringify({ org: ctx.org, ...m }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || ('Email service error ' + r.status));
      return j;
    }
  };
  if (sb) fetch('/api/send-mail').then(r => r.ok ? r.json() : {}).then(j => { window.hcMail.on = !!j.enabled; }).catch(() => { });

  let ctx = null; // {org, orgName, role, uid, email, name}
  let resolveReady;
  const readyP = new Promise(r => (resolveReady = r));
  const LVL = { owner: 4, admin: 3, team: 2, viewer: 1 };

  window.claude = Object.freeze({
    use: async name => {
      const c = await readyP;
      if (!c) return null;
      return { db: DB, user: USER, assets: ASSETS, downloads: DL }[name] || null;
    }
  });

  const esc = v => String(v ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const err = (e, fallback) => {
    const msg = e?.message || fallback || 'error';
    const x = new Error(msg);
    x.code = e?.code === '42501' || /row-level security|permission/i.test(msg) ? 'permission-denied' : (e?.code || 'error');
    return x;
  };
  const freeze = o => { try { return Object.freeze(JSON.parse(JSON.stringify(o ?? null))); } catch (e) { return o; } };

  /* ---------------- snapshots ---------------- */
  const docSnap = (id, data) => ({ id, exists: data != null, data: () => (data == null ? undefined : freeze(data)), get: f => data?.[f], metadata: { fromCache: false, hasPendingWrites: false } });
  const querySnap = docs => ({ docs, size: docs.length, empty: !docs.length, forEach: f => docs.forEach(f), metadata: { fromCache: false, hasPendingWrites: false } });

  /* ---------------- paths ---------------- */
  const splitDoc = path => { const a = String(path).split('/').filter(Boolean); return { coll: a.slice(0, -1).join('/'), id: a[a.length - 1] }; };

  /* ---------------- live listeners ---------------- */
  const listeners = new Set();
  const matches = (l, data) => l.filters.every(([f, op, v]) => {
    const x = data?.[f];
    switch (op) { case '==': return x === v; case '!=': return x !== v; case '<': return x < v; case '<=': return x <= v; case '>': return x > v; case '>=': return x >= v;
      case 'in': return Array.isArray(v) && v.includes(x); case 'array-contains': return Array.isArray(x) && x.includes(v); default: return true; }
  });
  const shape = (l) => {
    let arr = [...l.cache.entries()].map(([id, d]) => ({ id, d }));
    for (const [f, dir] of l.order) arr.sort((a, b) => { const x = a.d?.[f], y = b.d?.[f]; return (x > y ? 1 : x < y ? -1 : 0) * (dir === 'desc' ? -1 : 1); });
    if (l.lim) arr = arr.slice(0, l.lim);
    return querySnap(arr.map(r => docSnap(r.id, r.d)));
  };
  const emit = l => { try { l.kind === 'doc' ? l.cb(docSnap(l.id, l.cache.get(l.id) ?? null)) : l.cb(shape(l)); } catch (e) { console.error(e); } };
  function applyChange(coll, id, data) { // data null = deleted
    for (const l of listeners) {
      if (l.coll !== coll) continue;
      if (l.kind === 'doc') { if (l.id !== id) continue; if (data == null) l.cache.delete(id); else l.cache.set(id, data); emit(l); continue; }
      const had = l.cache.has(id);
      if (data != null && matches(l, data)) l.cache.set(id, data); else if (had) l.cache.delete(id); else continue;
      emit(l);
    }
  }
  async function fetchRows(coll, filters, id) {
    let q = sb.from('docs').select('id,data').eq('org', ctx.org).eq('coll', coll);
    if (id != null) q = q.eq('id', id);
    const pf = filters.find(([f, op]) => f === 'p' && op === '==');
    if (pf) q = q.eq('p', pf[2]);
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await q.range(from, from + 999);
      if (error) throw err(error);
      rows.push(...data);
      if (data.length < 1000) break;
    }
    return rows;
  }
  async function load(l) {
    const rows = await fetchRows(l.coll, l.filters, l.kind === 'doc' ? l.id : null);
    l.cache = new Map(rows.filter(r => l.kind === 'doc' || matches(l, r.data)).map(r => [r.id, r.data]));
    emit(l);
  }
  const refreshAll = () => { for (const l of listeners) load(l).catch(e => l.onErr?.(err(e))); };

  let channel = null;
  function startRealtime() {
    if (channel) sb.removeChannel(channel);
    let first = true;
    channel = sb.channel('docs-' + ctx.org)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs', filter: 'org=eq.' + ctx.org }, ev => {
        if (ev.eventType === 'DELETE') applyChange(ev.old.coll, ev.old.id, null);
        else applyChange(ev.new.coll, ev.new.id, ev.new.data);
      })
      .subscribe(st => { if (st === 'SUBSCRIBED') { if (!first) refreshAll(); first = false; } });
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ctx) refreshAll(); });
  addEventListener('online', () => { if (ctx) refreshAll(); });

  /* ---------------- db API ---------------- */
  class DocRef {
    constructor(coll, id) { this.coll = coll; this.id = id; this.path = coll + '/' + id; }
    async get() { const r = await fetchRows(this.coll, [], this.id); return docSnap(this.id, r[0]?.data ?? null); }
    async set(data) {
      const clean = JSON.parse(JSON.stringify(data ?? {}));
      const { error } = await sb.from('docs').upsert({ org: ctx.org, coll: this.coll, id: this.id, data: clean, updated_by: ctx.uid, updated_at: new Date().toISOString() });
      if (error) throw err(error);
      applyChange(this.coll, this.id, clean);
    }
    async update(patch) {
      const clean = JSON.parse(JSON.stringify(patch ?? {}));
      const { data, error } = await sb.rpc('doc_merge', { o: ctx.org, c: this.coll, i: this.id, patch: clean });
      if (error) throw err(error);
      applyChange(this.coll, this.id, data);
    }
    async delete() {
      const { error } = await sb.from('docs').delete().eq('org', ctx.org).eq('coll', this.coll).eq('id', this.id);
      if (error) throw err(error);
      applyChange(this.coll, this.id, null);
    }
    onSnapshot(cb, onErr) {
      const l = { kind: 'doc', coll: this.coll, id: this.id, filters: [], order: [], cb, onErr, cache: new Map() };
      listeners.add(l); load(l).catch(e => onErr?.(err(e)));
      return () => listeners.delete(l);
    }
    collection(sub) { return new Query(this.path + '/' + sub); }
  }
  class Query {
    constructor(coll, filters = [], order = [], lim = 0) { this.coll = coll; this.filters = filters; this.order = order; this.lim = lim; this.path = coll; }
    doc(id) { return new DocRef(this.coll, id ?? (crypto.randomUUID ? crypto.randomUUID().replace(/-/g, '') : String(Date.now()) + Math.random().toString(36).slice(2))); }
    where(f, op, v) { return new Query(this.coll, [...this.filters, [f, op, v]], this.order, this.lim); }
    orderBy(f, dir = 'asc') { return new Query(this.coll, this.filters, [...this.order, [f, dir]], this.lim); }
    limit(n) { return new Query(this.coll, this.filters, this.order, n); }
    async get() {
      const l = { kind: 'q', coll: this.coll, filters: this.filters, order: this.order, lim: this.lim, cache: new Map() };
      const rows = await fetchRows(this.coll, this.filters);
      for (const r of rows) if (matches(l, r.data)) l.cache.set(r.id, r.data);
      return shape(l);
    }
    async add(data) { const d = this.doc(); await d.set(data); return d; }
    onSnapshot(cb, onErr) {
      const l = { kind: 'q', coll: this.coll, filters: this.filters, order: this.order, lim: this.lim, cb, onErr, cache: new Map() };
      listeners.add(l); load(l).catch(e => onErr?.(err(e)));
      return () => listeners.delete(l);
    }
  }
  const DB = Object.freeze({
    collection: p => new Query(String(p).replace(/^\/|\/$/g, '')),
    doc: p => { const { coll, id } = splitDoc(p); return new DocRef(coll, id); }
  });

  /* ---------------- user API ---------------- */
  const USER = Object.freeze({
    id: async () => ctx.uid,
    isOwner: async () => ctx.role === 'owner',
    canEdit: async () => LVL[ctx.role] >= 3,
    can: async what => (what === 'data.write' ? LVL[ctx.role] >= 2 : LVL[ctx.role] >= 3),
    role: async () => ctx.role,
    profile: async () => ({ id: ctx.uid, name: ctx.name, email: ctx.email }),
    profiles: async ids => {
      const { data, error } = await sb.from('members').select('user_id,name').eq('org', ctx.org).in('user_id', ids || []);
      if (error) throw err(error);
      const o = {}; for (const m of data) o[m.user_id] = { id: m.user_id, name: m.name }; return o;
    }
  });

  /* ---------------- files ---------------- */
  const ASSETS = Object.freeze({
    upload: async file => {
      const id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/[^A-Za-z0-9]/g, '');
      const contentType = file.type || 'application/octet-stream';
      const { error } = await sb.storage.from('assets').upload(ctx.org + '/' + id, file, { contentType, upsert: false });
      if (error) throw err(error, 'Upload failed');
      return { id, url: '/_blob/' + id, contentType, sizeBytes: file.size, name: file.name };
    }
  });
  const DL = Object.freeze({
    save: async ({ filename, data, mimeType }) => {
      const blob = data instanceof Blob ? data : new Blob([data], { type: mimeType || 'application/octet-stream' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename || 'download';
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      return { saved: true };
    }
  });

  /* ---------------- /_blob/ via service worker ---------------- */
  async function shareAuthWithWorker(session) {
    if (!('caches' in window) || !ctx) return;
    try {
      const c = await caches.open('hc-auth');
      await c.put('/__hc_auth', new Response(JSON.stringify({ url: CFG.url, key: CFG.anonKey, org: ctx.org, token: session?.access_token || '' }), { headers: { 'content-type': 'application/json' } }));
    } catch (e) { }
  }
  async function startWorker() {
    if (!('serviceWorker' in navigator)) return;
    try {
      await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      if (navigator.serviceWorker.controller) return;
      await Promise.race([new Promise(r => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true })), new Promise(r => setTimeout(r, 4000))]);
    } catch (e) { console.warn('Service worker not available', e); }
  }

  /* ---------------- sign-in screen ---------------- */
  const css = `
  #hcAuth{position:fixed;inset:0;z-index:2147483000;display:flex;align-items:center;justify-content:center;background:#2a2e32;font:15px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:16px}
  #hcAuth .card{background:#fff;color:#1d2125;border-radius:14px;max-width:380px;width:100%;padding:26px 24px;box-shadow:0 10px 40px rgba(0,0,0,.35)}
  #hcAuth img{display:block;max-width:220px;margin:0 auto 6px}
  #hcAuth h1{font-size:18px;margin:10px 0 14px;text-align:center}
  #hcAuth label{display:block;font-size:13px;margin:10px 0 4px;color:#2a2e32}
  #hcAuth input,#hcAuth select{width:100%;box-sizing:border-box;padding:11px 12px;border:1px solid #c9cdd2;border-radius:8px;font-size:16px}
  #hcAuth button{width:100%;margin-top:16px;padding:12px;border:0;border-radius:8px;background:#00756a;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
  #hcAuth button[disabled]{opacity:.6}
  #hcAuth .links{display:flex;justify-content:space-between;margin-top:12px;font-size:13px}
  #hcAuth a{color:#00808a;cursor:pointer}
  #hcAuth .msg{margin-top:12px;font-size:13px;color:#b3261e;min-height:1em}
  #hcAuth .ok{color:#0a7a4b}
  @media (max-width:899px){
    #hcAuth{padding:0;display:flex;flex-direction:column;justify-content:flex-start;align-items:stretch;background:#fff;overflow:auto}
    #hcAuth .pic{display:block;order:-1;position:relative;flex:none;height:34vh;min-height:200px;background:#2a2e32 url(/signin-photo.jpg) 62% 70%/cover no-repeat}
    #hcAuth .pic::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(20,23,26,.88) 0%,rgba(20,23,26,.45) 55%,rgba(20,23,26,.1) 100%)}
    #hcAuth .cap{position:absolute;left:22px;right:22px;top:max(22px,env(safe-area-inset-top));z-index:1;color:#fff;font:700 28px/1.1 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;text-shadow:0 2px 10px rgba(0,0,0,.55)}
    #hcAuth .cap b{color:#c6f432}#hcAuth .cap small{display:none}
    #hcAuth .side{flex:1;background:#fff;border-top:6px solid #c6f432;margin-top:-18px;border-radius:18px 18px 0 0;position:relative;z-index:2;padding:22px 22px max(24px,env(safe-area-inset-bottom))}
    #hcAuth .card{box-shadow:none;border:0;border-radius:0;padding:0;max-width:440px;margin:0 auto;background:transparent}
    #hcAuth img{margin:0 0 10px;max-width:200px}
    #hcAuth h1{text-align:left;font-size:22px;color:#000;margin:6px 0 10px}
    #hcAuth label{font-weight:600;color:#000;font-size:15px}
    #hcAuth input,#hcAuth select{border-color:#8f999d;padding:13px;font-size:17px}
    #hcAuth button{padding:15px;font-size:17px}
    #hcAuth .links{font-size:15px;font-weight:600}
  }
  @media (min-width:900px){
    #hcAuth{padding:0;display:grid;grid-template-columns:minmax(400px,34%) 1fr;align-items:stretch;background:#fff}
    #hcAuth .side{display:flex;align-items:center;justify-content:center;padding:40px 48px;background:#fff;border-right:6px solid #c6f432;overflow:auto}
    #hcAuth .card{box-shadow:none;border:0;border-radius:0;padding:0;max-width:360px;background:transparent}
    #hcAuth img{margin:0 0 18px;max-width:240px}
    #hcAuth h1{text-align:left;font-size:22px;color:#000}
    #hcAuth label{font-weight:600;color:#000}
    #hcAuth input,#hcAuth select{border-color:#8f999d;padding:12px 13px}
    #hcAuth .pic{display:block;position:relative;background:#2a2e32 url(/signin-photo.jpg) center/cover no-repeat}
    #hcAuth .pic::after{content:"";position:absolute;inset:0;background:linear-gradient(180deg,rgba(20,23,26,.9) 0%,rgba(20,23,26,.55) 30%,rgba(20,23,26,0) 50%)}
    #hcAuth .cap{position:absolute;left:48px;right:48px;top:44px;z-index:1;color:#fff;font:700 clamp(28px,3vw,44px)/1.1 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;text-shadow:0 2px 12px rgba(0,0,0,.5)}
    #hcAuth .cap b{color:#c6f432}
    #hcAuth .cap small{display:block;margin-top:10px;font-size:16px;font-weight:500;color:#e3e7e9}
  }
  #hcAcct{position:fixed;left:10px;bottom:10px;z-index:2147482000;background:#1d2125;color:#fff;border:1px solid #c6f432;border-radius:999px;padding:6px 12px;font:13px system-ui,sans-serif;cursor:pointer;opacity:.9}
  #hcPanel{position:fixed;left:10px;bottom:48px;z-index:2147482001;background:#fff;color:#1d2125;border-radius:12px;box-shadow:0 8px 30px rgba(0,0,0,.3);width:min(380px,calc(100vw - 20px));max-height:70vh;overflow:auto;padding:16px;font:14px/1.4 system-ui,sans-serif}
  #hcPanel h3{margin:0 0 6px;font-size:15px}#hcPanel .sub{color:#5f656b;font-size:12px;margin-bottom:10px}
  #hcPanel table{width:100%;border-collapse:collapse;font-size:13px}#hcPanel td{padding:5px 2px;border-top:1px solid #eee;vertical-align:middle}
  #hcPanel input,#hcPanel select{padding:7px;border:1px solid #c9cdd2;border-radius:6px;font-size:14px}
  #hcPanel button{padding:7px 12px;border:0;border-radius:6px;background:#00756a;color:#fff;cursor:pointer;font-size:13px}
  #hcPanel button.ghost{background:#eef0f2;color:#1d2125}
  `;
  const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  function screen(html) {
    let el = document.getElementById('hcAuth');
    if (!el) { el = document.createElement('div'); el.id = 'hcAuth'; (document.body || document.documentElement).appendChild(el); }
    el.innerHTML = `<div class="side"><div class="card"><img src="/hubconst-logo.png" alt="HubConst">${html}</div></div><div class="pic" aria-hidden="true"><div class="cap">Build Better.<br><b>Manage Smarter.</b><small>RFIs, submittals, drawings, bids and daily logs for every jobsite.</small></div></div>`;
    return el;
  }
  const closeScreen = () => document.getElementById('hcAuth')?.remove();
  const ready = () => new Promise(r => document.readyState === 'loading' ? document.addEventListener('DOMContentLoaded', r, { once: true }) : r());

  function signInScreen(mode = 'in', note = '') {
    const up = mode === 'up', reset = mode === 'reset';
    const el = screen(`<h1>${reset ? 'Reset your password' : up ? 'Create your HubConst account' : 'Sign in to HubConst'}</h1>
      <form id="hcF">${up ? '<label for="hcN">Your name</label><input id="hcN" autocomplete="name" required>' : ''}
      <label for="hcE">Email</label><input id="hcE" type="email" autocomplete="email" required>
      ${reset ? '' : `<label for="hcP">Password</label><input id="hcP" type="password" minlength="8" autocomplete="${up ? 'new-password' : 'current-password'}" required>`}
      <button type="submit">${reset ? 'Email me a reset link' : up ? 'Create account' : 'Sign in'}</button></form>
      <div class="links">${up || reset ? '<a data-m="in">I have an account</a>' : '<a data-m="up">Create an account</a><a data-m="reset">Forgot password?</a>'}</div>
      <div class="msg${note ? ' ok' : ''}" id="hcMsg">${esc(note)}</div>`);
    el.querySelectorAll('[data-m]').forEach(a => a.onclick = () => signInScreen(a.dataset.m));
    el.querySelector('#hcF').onsubmit = async e => {
      e.preventDefault();
      const b = el.querySelector('button'), msg = el.querySelector('#hcMsg'); b.disabled = true; msg.className = 'msg'; msg.textContent = '';
      const email = el.querySelector('#hcE').value.trim(), pw = el.querySelector('#hcP')?.value;
      try {
        if (reset) {
          const { error } = await sb.auth.resetPasswordForEmail(email, { redirectTo: location.origin + '/?reset=1' });
          if (error) throw error; msg.className = 'msg ok'; msg.textContent = 'Check your email for the reset link.';
        } else if (up) {
          const { data, error } = await sb.auth.signUp({ email, password: pw, options: { data: { name: el.querySelector('#hcN').value.trim() }, emailRedirectTo: location.origin } });
          if (error) throw error;
          if (!data.session) { msg.className = 'msg ok'; msg.textContent = 'Check your email to confirm your account, then sign in.'; }
        } else {
          const { error } = await sb.auth.signInWithPassword({ email, password: pw });
          if (error) throw error;
        }
      } catch (x) { msg.textContent = x.message || 'Something went wrong'; }
      b.disabled = false;
    };
  }

  function newPasswordScreen() {
    const el = screen(`<h1>Choose a new password</h1><form id="hcF"><label for="hcP">New password</label><input id="hcP" type="password" minlength="8" autocomplete="new-password" required><button type="submit">Save password</button></form><div class="msg" id="hcMsg"></div>`);
    el.querySelector('#hcF').onsubmit = async e => {
      e.preventDefault();
      const { error } = await sb.auth.updateUser({ password: el.querySelector('#hcP').value });
      if (error) { el.querySelector('#hcMsg').textContent = error.message; return; }
      history.replaceState(null, '', location.pathname); start();
    };
  }

  function createCompanyScreen(user) {
    const el = screen(`<h1>Set up your company</h1><p style="font-size:14px;color:#2a2e32;margin:0">You're signed in as ${esc(user.email)}. If your company already uses HubConst, ask its admin to invite this email. Otherwise, start your company here.</p>
      <form id="hcF"><label for="hcC">Company name</label><input id="hcC" required><button type="submit">Start my company</button></form>
      <div class="links"><a id="hcOut">Sign out</a><a id="hcRe">I was invited, check again</a></div><div class="msg" id="hcMsg"></div>`);
    el.querySelector('#hcOut').onclick = () => sb.auth.signOut();
    el.querySelector('#hcRe').onclick = () => start();
    el.querySelector('#hcF').onsubmit = async e => {
      e.preventDefault();
      const { error } = await sb.rpc('create_org', { org_name: el.querySelector('#hcC').value.trim() });
      if (error) { el.querySelector('#hcMsg').textContent = error.message; return; }
      start();
    };
  }

  /* ---------------- account + team panel ---------------- */
  const ROLE_TXT = { owner: 'Owner', admin: 'Admin', team: 'Project team', viewer: 'Viewer' };
  function accountButton() {
    if (document.getElementById('hcAcct')) return;
    const b = document.createElement('button'); b.id = 'hcAcct'; b.type = 'button'; b.textContent = 'Account';
    b.onclick = () => { const p = document.getElementById('hcPanel'); p ? p.remove() : openPanel(); };
    document.body.appendChild(b);
  }
  async function openPanel() {
    const p = document.createElement('div'); p.id = 'hcPanel'; p.setAttribute('role', 'dialog'); p.setAttribute('aria-label', 'Account');
    document.body.appendChild(p);
    const admin = LVL[ctx.role] >= 3;
    let members = [], invites = [];
    const [m, i] = await Promise.all([
      sb.from('members').select('user_id,name,email,role').eq('org', ctx.org).order('created_at'),
      admin ? sb.from('invites').select('email,role').eq('org', ctx.org).order('created_at') : Promise.resolve({ data: [] })
    ]);
    members = m.data || []; invites = i.data || [];
    const opts = r => ['admin', 'team', 'viewer'].map(x => `<option value="${x}"${x === r ? ' selected' : ''}>${ROLE_TXT[x]}</option>`).join('');
    p.innerHTML = `<h3>${esc(ctx.name || ctx.email)}</h3><div class="sub">${esc(ctx.email)} · ${esc(ctx.orgName)} · ${ROLE_TXT[ctx.role]}</div>
      <h3>Team access</h3><table>${members.map(x => `<tr><td>${esc(x.name || x.email)}<br><span class="sub">${esc(x.email)}</span></td><td>${admin && x.role !== 'owner' && x.user_id !== ctx.uid ? `<select data-u="${esc(x.user_id)}">${opts(x.role)}</select> <button class="ghost" data-rm="${esc(x.user_id)}" type="button">Remove</button>` : ROLE_TXT[x.role]}</td></tr>`).join('')}
      ${invites.map(x => `<tr><td>${esc(x.email)}<br><span class="sub">Invited, not signed up yet</span></td><td>${ROLE_TXT[x.role]} <button class="ghost" data-ci="${esc(x.email)}" type="button">Cancel</button></td></tr>`).join('')}</table>
      ${admin ? `<form id="hcInv" style="margin-top:10px;display:flex;gap:6px;flex-wrap:wrap"><input id="hcIE" type="email" placeholder="Email to invite" required style="flex:1 1 160px"><select id="hcIR">${opts('team')}</select><button type="submit">Invite</button></form><div class="sub" style="margin-top:6px">They sign up at this address with that email and land in your company.</div>` : ''}
      <div style="margin-top:14px;display:flex;justify-content:space-between"><button class="ghost" id="hcClose" type="button">Close</button><button class="ghost" id="hcSignOut" type="button">Sign out</button></div>
      <div class="sub" id="hcPMsg" style="color:#b3261e"></div>`;
    const say = t => (p.querySelector('#hcPMsg').textContent = t || '');
    const run = async (fn, args) => { const { error } = await sb.rpc(fn, args); if (error) say(error.message); else { p.remove(); openPanel(); } };
    p.querySelector('#hcClose').onclick = () => p.remove();
    p.querySelector('#hcSignOut').onclick = async () => { await sb.auth.signOut(); location.reload(); };
    p.querySelectorAll('select[data-u]').forEach(s => s.onchange = () => run('set_member_role', { o: ctx.org, uid: s.dataset.u, r: s.value }));
    p.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { if (confirm('Remove this person from ' + ctx.orgName + '?')) run('remove_member', { o: ctx.org, uid: b.dataset.rm }); });
    p.querySelectorAll('[data-ci]').forEach(b => b.onclick = () => run('cancel_invite', { o: ctx.org, em: b.dataset.ci }));
    const f = p.querySelector('#hcInv'); if (f) f.onsubmit = e => { e.preventDefault(); run('invite_member', { o: ctx.org, em: p.querySelector('#hcIE').value, r: p.querySelector('#hcIR').value }); };
  }

  /* ---------------- start-up ---------------- */
  let started = false, running = null;
  function start() { return running || (running = boot().finally(() => { running = null; })); }
  async function boot() {
    await ready();
    if (!sb) { screen('<h1>Setup needed</h1><p>This copy of HubConst is not connected to its database yet (config.js).</p>'); resolveReady(null); return; }
    if (/[?&]reset=1/.test(location.search) || /type=recovery/.test(location.hash)) { const { data } = await sb.auth.getSession(); if (data.session) { newPasswordScreen(); return; } }
    const { data: { session } } = await sb.auth.getSession();
    if (!session) { signInScreen(); return; }
    const user = session.user;
    await sb.rpc('accept_invites');
    const { data: mem, error } = await sb.from('members').select('org,role,name,orgs(name)').eq('user_id', user.id).order('created_at');
    if (error) { screen(`<h1>Could not load your account</h1><p>${esc(error.message)}</p>`); return; }
    if (!mem.length) { createCompanyScreen(user); return; }
    const pick = mem.find(x => x.org === localStorage.getItem('hc.org')) || mem[0];
    localStorage.setItem('hc.org', pick.org);
    ctx = { org: pick.org, orgName: pick.orgs?.name || 'Company', role: pick.role, uid: user.id, email: user.email, name: pick.name || user.user_metadata?.name || user.email };
    await shareAuthWithWorker(session);
    await startWorker();
    try { sb.realtime.setAuth(session.access_token); } catch (e) { }
    startRealtime();
    closeScreen();
    accountButton();
    if (!started) { started = true; resolveReady(ctx); }
  }
  if (sb) sb.auth.onAuthStateChange((ev, session) => {
    if (ev === 'TOKEN_REFRESHED' || ev === 'SIGNED_IN') { shareAuthWithWorker(session); if (session) sb.realtime.setAuth(session.access_token); }
    if (ev === 'SIGNED_IN' && !ctx) setTimeout(start, 0);
    if (ev === 'SIGNED_OUT') { if (ctx) location.reload(); else signInScreen(); }
    if (ev === 'PASSWORD_RECOVERY') newPasswordScreen();
  });
  start();
})();
