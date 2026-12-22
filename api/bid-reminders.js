// Daily job (Vercel Cron, see vercel.json): emails bid reminders that are due today.
// Only for bid packages whose invitations were sent from HubConst (f.autoRem). Needs RESEND_API_KEY,
// SUPABASE_SECRET_KEY (server-only, reads every company's bids) and CRON_SECRET in Vercel settings.
const { EMAIL_RX, sb, sendAll, fmtD } = require('./_mail');

const TZ = process.env.REMINDER_TZ || 'America/Chicago';
const SITE = process.env.SITE_URL || 'https://www.hubconst.com';
const ACTIVE = ['Invitations sent', 'Open'];
const SKIP = ['Declined', 'Not interested', 'Bid received'];

const ymd = d => new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const plus = (s, n) => { const [y, m, d] = s.split('-').map(Number); const t = new Date(Date.UTC(y, m - 1, d + n)); return t.toISOString().slice(0, 10); };
const days = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const remDays = F => String(F.remind ?? '7,3,1').split(/[^\d]+/).map(Number).filter(n => n > 0).sort((a, b) => b - a);
const remNext = F => { if (!F.due) return ''; const last = F.lastRem || F.invited || ''; return [...remDays(F).map(d => plus(F.due, -d)), F.due].find(d => d > last && d <= F.due) || ''; };
const due = F => F.due ? fmtD(F.due) + (F.dueTime ? ' at ' + F.dueTime : '') : '(no due date)';

function body(it, p, co, F, today) {
  const d = days(today, F.due), link = it.share ? `${SITE}/bid?t=${it.share}` : '';
  const ad = (it.ad || []).filter(x => x.no || x.desc);
  const info = [
    `Project: ${p.name || ''}${p.num ? ' (Job ' + p.num + ')' : ''}`, p.addr ? 'Location: ' + p.addr : '',
    `Bid package: ${F.title || ''}`, F.trade ? 'Trade: ' + F.trade : '', '',
    `BIDS DUE: ${due(F)}`, F.submitTo ? 'Submit bids to: ' + F.submitTo : '',
    F.prebid ? `Pre-bid meeting: ${fmtD(F.prebid)}${F.prebidTime ? ' at ' + F.prebidTime : ''}${F.prebidLoc ? ', ' + F.prebidLoc : ''}` : '',
    F.rfiBy ? 'Questions due by: ' + fmtD(F.rfiBy) : '',
    link ? '\nView and download the plans, specifications and addenda, and tell us whether you are interested in bidding:\n' + link : '',
    ad.length ? '\nAddenda issued:\n' + ad.map(x => `  • Addendum ${x.no || ''}${x.date ? ' (' + fmtD(x.date) + ')' : ''}${x.desc ? ': ' + x.desc : ''}`).join('\n') : ''
  ].filter((x, i) => x !== '' || i === 4).join('\n');
  const sig = co.name ? `\n\n--\n${co.name}${[co.addr, [co.phone, co.email].filter(Boolean).join(' · '), co.web].filter(Boolean).map(x => '\n' + x).join('')}\nSent from HubConst` : '\n\nSent from HubConst';
  return `Hello,\n\nThis is a reminder that bids for the project below are due ${d === 0 ? 'TODAY, ' : d === 1 ? 'tomorrow, ' : d > 1 ? 'in ' + d + ' days, ' : ''}${due(F)}.\n\n${info}\n\nIf you have already submitted or do not plan to bid, please let us know.\n\nThank you,${sig}`;
}

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  const secret = process.env.SUPABASE_SECRET_KEY;
  if (!process.env.CRON_SECRET || req.headers.authorization !== 'Bearer ' + process.env.CRON_SECRET) return res.status(401).json({ error: 'Not allowed' });
  if (!process.env.RESEND_API_KEY || !secret) return res.status(200).json({ skipped: 'email or Supabase secret key not set' });
  const today = ymd(new Date()), out = [];
  const bids = await sb(`/rest/v1/docs?select=org,id,data&coll=eq.items&data->>m=eq.bid&data->f->>autoRem=not.is.null`, { secret });
  for (const row of bids || []) {
    const it = row.data || {}, F = it.f || {};
    try {
      if (!ACTIVE.includes(it.status) || !F.due || F.due < today || F.lastRem === today) continue;
      const nx = remNext(F); if (!nx || nx > today) continue;
      const q = `org=eq.${row.org}`;
      const [bd] = await sb(`/rest/v1/docs?select=data&${q}&coll=eq.bidders&id=eq.${encodeURIComponent(row.id)}`, { secret }) || [];
      const list = [...new Set(((bd && bd.data && bd.data.bd) || []).filter(b => !SKIP.includes(b.st)).map(b => String(b.email || '').trim()).filter(e => EMAIL_RX.test(e)))];
      if (!list.length) continue;
      const [pj] = await sb(`/rest/v1/docs?select=data&${q}&coll=eq.projects&id=eq.${encodeURIComponent(it.p || '')}`, { secret }) || [];
      const [cd] = await sb(`/rest/v1/docs?select=data&${q}&coll=eq.setup&id=eq.company`, { secret }) || [];
      const p = (pj && pj.data) || {}, co = (cd && cd.data) || {};
      const k = (F.remCount || 0) + 1, replyTo = EMAIL_RX.test(F.replyTo || '') ? F.replyTo : (EMAIL_RX.test(co.email || '') ? co.email : '');
      const subject = `Reminder${k > 1 ? ' #' + k : ''}: bids due ${due(F)} – ${p.name || ''}${F.title ? ' – ' + F.title : ''}`;
      if (!replyTo) { out.push({ id: row.id, skipped: 'no reply-to address' }); continue; }
      await sendAll({ fromName: co.name || 'HubConst', replyTo, to: [], cc: [], bcc: list, subject, text: body(it, p, co, F, today) });
      const log = { to: list.length + ' bidders (BCC)', cc: '', subject, at: Date.now(), via: 'HubConst (automatic)' };
      const data = { ...it, f: { ...F, lastRem: today, remCount: k }, mail: [...(it.mail || []), log].slice(-40), u: Date.now() };
      await sb(`/rest/v1/docs?${q}&coll=eq.items&id=eq.${encodeURIComponent(row.id)}`, { secret, method: 'PATCH', body: { data, updated_at: new Date().toISOString() }, prefer: 'return=minimal' });
      out.push({ id: row.id, sent: list.length });
    } catch (e) { out.push({ id: row.id, error: e.message }); }
  }
  return res.status(200).json({ today, checked: (bids || []).length, results: out });
};
