// Shared helpers for HubConst email functions (files starting with _ are not routes on Vercel).
const SB_URL = process.env.SUPABASE_URL || 'https://altzaywkepxokfnvqbiv.supabase.co';
const SB_ANON = process.env.SUPABASE_ANON_KEY || 'sb_publishable_aaRmz_Z4nDR9J7l1l_-8Dg_Qo5mnSNQ';
const FROM_ADDR = process.env.MAIL_FROM || 'notifications@hubconst.com';
const EMAIL_RX = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/;

const emails = v => [...new Set(String(v || '').split(/[,;\s]+/).map(x => x.trim().replace(/^<|>$/g, '')).filter(Boolean))];
const cleanName = v => String(v || '').replace(/["<>\r\n\\]/g, '').trim().slice(0, 80);

// Calls the Supabase REST API. key: a user's access token, or the server secret key for the reminder job.
async function sb(path, { token, secret, method = 'GET', body, prefer } = {}) {
  const h = { apikey: secret || SB_ANON, 'content-type': 'application/json' };
  if (token) h.authorization = 'Bearer ' + token;
  else if (secret && secret.startsWith('eyJ')) h.authorization = 'Bearer ' + secret; // legacy service_role JWT
  if (prefer) h.prefer = prefer;
  const r = await fetch(SB_URL + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  const t = await r.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { }
  if (!r.ok) { const e = new Error((j && (j.message || j.msg || j.error_description)) || ('Supabase ' + r.status)); e.status = r.status; throw e; }
  return j;
}

// Sends through Resend. Bidder lists go as BCC in groups (Resend allows 50 addresses per message).
async function resend(msg) {
  const r = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + process.env.RESEND_API_KEY, 'content-type': 'application/json' },
    body: JSON.stringify(msg)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Email service: ' + (j.message || j.name || r.status));
  return j.id;
}

async function sendAll({ fromName, replyTo, to, cc, bcc, subject, text }) {
  const from = `${cleanName(fromName) || 'HubConst'} <${FROM_ADDR}>`;
  const base = { from, subject: String(subject).slice(0, 300), text: String(text).slice(0, 60000), ...(replyTo ? { reply_to: replyTo } : {}) };
  const ids = [];
  if (bcc.length) {
    // To: the people typed in To (or the sender, so they get a copy); everyone else hidden in BCC
    const head = to.length ? to : (replyTo ? [replyTo] : []);
    if (!head.length) throw new Error('No To address');
    for (let i = 0; i < bcc.length; i += 45) ids.push(await resend({ ...base, to: head, ...(cc.length && i === 0 ? { cc } : {}), bcc: bcc.slice(i, i + 45) }));
  } else {
    if (to.length + cc.length > 50) throw new Error('Too many people in To and CC (50 at most). Put the rest in BCC.');
    ids.push(await resend({ ...base, to, ...(cc.length ? { cc } : {}) }));
  }
  return ids;
}

const fmtD = s => { if (!/^\d{4}-\d\d-\d\d$/.test(s || '')) return s || ''; const [y, m, d] = s.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' }); };

module.exports = { SB_URL, SB_ANON, EMAIL_RX, emails, cleanName, sb, sendAll, fmtD };
