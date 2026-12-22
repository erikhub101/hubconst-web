// POST /api/send-mail: a signed-in Admin or Project team member sends an email from HubConst.
// GET /api/send-mail: tells the app whether sending is turned on.
const { EMAIL_RX, emails, sb, sendAll } = require('./_mail');

const COLLS = ['items', 'cost', 'bidders'];
const MAX_RECIPIENTS = 300;

module.exports = async (req, res) => {
  res.setHeader('cache-control', 'no-store');
  if (req.method === 'GET') return res.status(200).json({ enabled: !!process.env.RESEND_API_KEY });
  if (req.method !== 'POST') return res.status(405).json({ error: 'Use POST' });
  if (!process.env.RESEND_API_KEY) return res.status(503).json({ error: 'Email sending is not set up yet' });
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Sign in again to send email' });
  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = null; } }
  if (!b || typeof b !== 'object') return res.status(400).json({ error: 'Bad request' });
  const { org, ref, subject, text } = b;
  if (!/^[0-9a-f-]{36}$/i.test(String(org || ''))) return res.status(400).json({ error: 'Bad company id' });
  if (!String(subject || '').trim() || !String(text || '').trim()) return res.status(400).json({ error: 'Add a subject and a message' });
  const to = emails(b.to), cc = emails(b.cc), bcc = emails(b.bcc);
  const all = [...to, ...cc, ...bcc], bad = all.filter(e => !EMAIL_RX.test(e));
  if (bad.length) return res.status(400).json({ error: 'Not a valid email address: ' + bad.slice(0, 3).join(', ') });
  if (!all.length) return res.status(400).json({ error: 'Add who it goes to' });
  if (all.length > MAX_RECIPIENTS) return res.status(400).json({ error: `Too many recipients (${MAX_RECIPIENTS} at most)` });
  try {
    // Who is sending, and are they Admin or Project team in this company?
    const user = await sb('/auth/v1/user', { token });
    if (!user || !user.id || !user.email) return res.status(401).json({ error: 'Sign in again to send email' });
    const lvl = await sb('/rest/v1/rpc/my_level', { token, method: 'POST', body: { o: org } });
    if (!(Number(lvl) >= 2)) return res.status(403).json({ error: 'Only Admin and Project team members can send email' });
    // If the email is about a record, the sender must be able to read that record
    if (ref && ref.coll) {
      if (!COLLS.includes(ref.coll) || !/^[\w-]{1,80}$/.test(String(ref.id || ''))) return res.status(400).json({ error: 'Bad record' });
      const rows = await sb(`/rest/v1/docs?select=id&org=eq.${org}&coll=eq.${ref.coll}&id=eq.${encodeURIComponent(ref.id)}`, { token });
      if (!rows || !rows.length) return res.status(403).json({ error: 'You do not have access to that record' });
    }
    const [mem] = await sb(`/rest/v1/members?select=name&org=eq.${org}&user_id=eq.${user.id}`, { token }) || [];
    const co = await sb(`/rest/v1/docs?select=data&org=eq.${org}&coll=eq.setup&id=eq.company`, { token }).catch(() => []);
    const coName = (co && co[0] && co[0].data && co[0].data.name) || '';
    const who = (mem && mem.name) || user.user_metadata?.name || '';
    const fromName = who && coName ? `${who}, ${coName}` : (coName || who || 'HubConst');
    const ids = await sendAll({ fromName, replyTo: user.email, to, cc, bcc, subject, text });
    return res.status(200).json({ sent: all.length, messages: ids.length, replyTo: user.email });
  } catch (e) {
    return e.status === 401 ? res.status(401).json({ error: 'Sign in again to send email' }) : res.status(502).json({ error: e.message || 'Could not send' });
  }
};
