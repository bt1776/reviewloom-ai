const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { generateTemplates } = require('./lib/templates');
const { gradeHeuristic } = require('./lib/grader');
const { createStore } = require('./lib/store');
const mail = require('./lib/mail');

const PROD = !!(process.env.RENDER || process.env.NODE_ENV === 'production');
const ANON_LIMIT = Number(process.env.ANON_DAILY_LIMIT) || 2;
const SAMPLE_REVIEWS = require('./lib/samples');
const FREE_LIMIT = Number(process.env.FREE_DAILY_LIMIT) || 5;
const PAYMENT_LINK = process.env.STRIPE_PAYMENT_LINK || 'https://buy.stripe.com/fZu8wOa3qbcx3lz2Le7Zu02';
const SITE = 'https://reviewloomai.com';
const COOKIE = 'rl_session', SESSION_DAYS = 30, TOKEN_MIN = 15;
const PRO_STATUSES = ['active', 'trialing', 'past_due'];
const TONES = ['warm', 'professional', 'upbeat', 'apologetic'];
const LENGTHS = ['short', 'medium', 'long'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const SUBS = path.join(__dirname, 'data', 'subscribers.json');

const today = () => new Date().toISOString().slice(0, 10);
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const cleanEmail = e => String(e || '').trim().toLowerCase();
const validEmail = e => EMAIL_RE.test(e) && e.length <= 254;

let SECRET = process.env.SESSION_SECRET;
if (!SECRET) {
  SECRET = crypto.randomBytes(32).toString('hex');
  console[PROD ? 'error' : 'warn']('SESSION_SECRET not set: using a random secret, sessions reset on restart.');
}

// ---- signed session cookie: <userId>.<expiresMs>.<hmac> ----
const sign = v => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function makeSession(userId) { const v = `${userId}.${Date.now() + SESSION_DAYS * 864e5}`; return `${v}.${sign(v)}`; }
function readSession(raw) {
  if (!raw) return null;
  const i = raw.lastIndexOf('.'); if (i < 0) return null;
  const v = raw.slice(0, i), mac = raw.slice(i + 1), good = sign(v);
  if (mac.length !== good.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(good))) return null;
  const [userId, exp] = v.split('.');
  return Number(exp) > Date.now() ? userId : null;
}
function getCookie(req, name) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const j = part.indexOf('='); if (j < 0) continue;
    if (part.slice(0, j).trim() === name) { try { return decodeURIComponent(part.slice(j + 1).trim()); } catch { return null; } }
  }
  return null;
}
const cookieOpts = () => ({ httpOnly: true, secure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE !== '0' : PROD, sameSite: 'lax', path: '/', maxAge: SESSION_DAYS * 864e5 });

// ---- tiny in-memory throttle for sign-in emails (abuse guard) ----
const throttle = new Map();
function allow(key, max, windowMs) {
  const t = Date.now(), arr = (throttle.get(key) || []).filter(x => t - x < windowMs);
  if (throttle.size > 20000) throttle.clear();
  if (arr.length >= max) { throttle.set(key, arr); return false; }
  arr.push(t); throttle.set(key, arr); return true;
}

function llmConfig() {
  if (process.env.XAI_API_KEY) return { key: process.env.XAI_API_KEY, base: 'https://api.x.ai/v1', model: process.env.LLM_MODEL || 'grok-3-mini' };
  if (process.env.OPENAI_API_KEY) return { key: process.env.OPENAI_API_KEY, base: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1', model: process.env.LLM_MODEL || 'gpt-4o-mini' };
  return null;
}

async function llmGrade(review, reply, rating) {
  const c = llmConfig(); if (!c) return null;
  const prompt = `You grade a business owner's public reply to a Google review. Criteria: thanks the reviewer, references specifics, apologizes and takes ownership when negative, invites offline contact for problems, not defensive, no public freebies, no private details, human tone, appropriate length, signed by a person.
Star rating: ${rating || 'unknown'}.
Review: """${review}"""
Reply: """${reply}"""
Return ONLY JSON: {"score": integer 0-100, "strengths": [up to 4 short strings], "tips": [up to 5 short actionable strings]}`;
  const r = await fetch(c.base + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.key },
    body: JSON.stringify({ model: c.model, temperature: 0.2, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('LLM HTTP ' + r.status);
  const j = await r.json();
  const txt = j.choices[0].message.content.replace(/```json|```/g, '').trim();
  const o = JSON.parse(txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1));
  const score = Math.max(0, Math.min(100, Math.round(Number(o.score))));
  if (!Number.isFinite(score)) throw new Error('bad score');
  const arr = a => (Array.isArray(a) ? a : []).filter(s => typeof s === 'string').map(s => s.slice(0, 300)).slice(0, 5);
  return { score, grade: score >= 85 ? 'A' : score >= 70 ? 'B' : score >= 55 ? 'C' : score >= 40 ? 'D' : 'F', strengths: arr(o.strengths), tips: arr(o.tips) };
}

function localSeoRule(o) {
  const bits = [o.service && `the service "${o.service}"`, o.city && `the city/town "${o.city}"`].filter(Boolean);
  if (!bits.length) return '';
  return `Local SEO: in each reply, naturally mention ${bits.join(' and ')} exactly once, woven into a normal sentence. Do not repeat them, list keywords, or force them in awkwardly.\n`;
}

async function llmReplies(o) {
  const c = llmConfig(); if (!c) return null;
  const { key, base, model } = c;
  const prompt = `Write 3 distinct reply options to this Google review on behalf of the business owner.
Business: ${o.businessName || 'our business'} (${o.businessType || 'small business'}). Star rating: ${o.rating || 'unknown'}. Tone: ${o.tone}. Length: ${o.length} (short=1-2 sentences, medium=3-4, long=5-6).
Rules: sound human, reference specifics from the review, never invent facts or offer discounts, no hashtags or emojis. For negative reviews, apologize, take ownership, and invite them to continue offline.
${localSeoRule(o)}Return ONLY a JSON array of 3 strings.
Review: """${o.review}"""`;
  const r = await fetch(base + '/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
    body: JSON.stringify({ model, temperature: 0.8, messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(20000)
  });
  if (!r.ok) throw new Error('LLM HTTP ' + r.status);
  const j = await r.json();
  const txt = j.choices[0].message.content.replace(/```json|```/g, '').trim();
  const arr = JSON.parse(txt.slice(txt.indexOf('['), txt.lastIndexOf(']') + 1));
  return arr.filter(s => typeof s === 'string').slice(0, 3);
}

function saveLocal(email) {
  let list = [];
  try { list = JSON.parse(fs.readFileSync(SUBS, 'utf8')); } catch {}
  if (!list.some(s => s.email === email)) { list.push({ email, at: new Date().toISOString() }); fs.writeFileSync(SUBS, JSON.stringify(list, null, 2)); }
}

// Returns true on success (incl. already subscribed); throws on failure. Never logs the key.
async function buttondownSubscribe(email, ip) {
  const r = await fetch('https://api.buttondown.com/v1/subscribers', {
    method: 'POST',
    headers: {
      'Authorization': 'Token ' + process.env.BUTTONDOWN_API_KEY,
      'Content-Type': 'application/json',
      'X-Buttondown-Collision-Behavior': 'add', // merge tags instead of 400 for existing subscribers
    },
    body: JSON.stringify({ email_address: email, tags: ['reviewloom'], ...(ip ? { ip_address: ip } : {}) }),
    signal: AbortSignal.timeout(10000),
  });
  if (r.ok) return true;
  const text = (await r.text().catch(() => '')).slice(0, 500);
  if (r.status === 400 && /already|exists|duplicate/i.test(text)) return true;
  throw new Error(`Buttondown HTTP ${r.status}: ${text}`);
}

function createApp({ store, stripe } = {}) {
  store = store || createStore();
  if (stripe === undefined && process.env.STRIPE_SECRET_KEY) stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
  const app = express();
  app.locals.store = store;
  fs.mkdirSync(path.dirname(SUBS), { recursive: true });
  if (process.env.TRUST_PROXY || process.env.RENDER) app.set('trust proxy', 1); // Render sits behind one proxy; needed for per-IP limits
  const baseUrl = req => (process.env.APP_URL || (PROD ? SITE : `${req.protocol}://${req.get('host')}`)).replace(/\/$/, '');
  const wrapA = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

  function limitFor(user) { return !user ? ANON_LIMIT : user.pro ? Infinity : FREE_LIMIT; }
  // Render fronts every service with Cloudflare, which sets CF-Connecting-IP to the real client and overwrites any
  // client-supplied value. req.ip (trust proxy 1) is a rotating Render/Cloudflare hop, so per-IP limits never held.
  const BEHIND_PROXY = !!(process.env.TRUST_PROXY || process.env.RENDER);
  const clientIp = req => {
    const cf = BEHIND_PROXY && String(req.get('cf-connecting-ip') || '').trim();
    return cf && /^[0-9a-fA-F:.]{3,45}$/.test(cf) ? cf : req.ip;
  };
  const subjectFor = (req, user) => (user ? 'user:' + user.id : 'ip:' + clientIp(req));
  async function usageInfo(req, user) {
    const used = await store.getUsage(subjectFor(req, user), today()), limit = limitFor(user);
    return { used, limit: Number.isFinite(limit) ? limit : null, remaining: Number.isFinite(limit) ? Math.max(0, limit - used) : null };
  }
  const publicUser = u => u && { id: u.id, email: u.email, pro: !!u.pro, plan: u.pro ? 'pro' : 'free', subscription_status: u.subscription_status || null, has_billing: !!u.stripe_customer_id };

  async function setPro(user, patch, base) {
    const before = !!user.pro;
    const u = await store.updateUser(user.id, patch);
    if (u && u.pro && !before && !u.pro_welcomed) {
      await store.updateUser(u.id, { pro_welcomed: true });
      mail.welcomePro(u.email, base).catch(e => console.error('Pro welcome email failed:', e.message));
    }
    return u;
  }

  // ---- Stripe webhook: needs the raw body, so it is registered before express.json ----
  app.post('/api/stripe/webhook', express.raw({ type: '*/*', limit: '1mb' }), wrapA(async (req, res) => {
    const secret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return res.status(503).json({ error: 'Webhook not configured' });
    let event;
    try {
      const verifier = stripe || require('stripe')('sk_unused');
      event = verifier.webhooks.constructEvent(req.body, req.get('stripe-signature') || '', secret);
    } catch (e) { return res.status(400).json({ error: 'Invalid signature' }); }
    const base = process.env.APP_URL || SITE;
    const o = event.data.object;
    if (event.type === 'checkout.session.completed') {
      let user = o.client_reference_id ? await store.getUserById(o.client_reference_id) : null;
      const email = cleanEmail((o.customer_details && o.customer_details.email) || o.customer_email);
      if (!user && email) user = await store.getUserByEmail(email);
      if (!user && email && validEmail(email)) user = await store.createUser(email); // paid before signing in: account waits for them
      if (user) await setPro(user, { pro: true, stripe_customer_id: o.customer || user.stripe_customer_id, stripe_subscription_id: o.subscription || user.stripe_subscription_id, subscription_status: 'active' }, base);
      else console.warn('Stripe checkout completed with no matching user:', o.id);
    } else if (event.type === 'customer.subscription.updated' || event.type === 'customer.subscription.deleted') {
      const meta = o.metadata || {};
      let user = meta.user_id ? await store.getUserById(meta.user_id) : null;
      if (!user && o.customer) user = await store.getUserByCustomer(o.customer);
      if (!user && o.customer && stripe) {
        try { const c = await stripe.customers.retrieve(o.customer); if (c && c.email) user = await store.getUserByEmail(cleanEmail(c.email)); } catch (e) { console.error('Stripe customer lookup failed:', e.message); }
      }
      if (user) {
        const status = event.type === 'customer.subscription.deleted' ? 'canceled' : o.status;
        await setPro(user, { pro: PRO_STATUSES.includes(status), subscription_status: status, stripe_customer_id: o.customer || user.stripe_customer_id, stripe_subscription_id: o.id }, base);
      } else console.warn('Stripe subscription event with no matching user:', o.id);
    }
    res.json({ received: true });
  }));

  app.use(express.json({ limit: '20kb' }));
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));

  // Attach req.user from session cookie
  app.use(wrapA(async (req, res, next) => {
    const id = readSession(getCookie(req, COOKIE));
    req.user = id ? (await store.getUserById(id)) || null : null;
    next();
  }));
  const needUser = (req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Please sign in.' }));

  // ---- auth ----
  app.post('/api/auth/request', wrapA(async (req, res) => {
    const email = cleanEmail((req.body || {}).email);
    if (!validEmail(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
    if (!allow('e:' + email, 5, 15 * 6e4) || !allow('i:' + clientIp(req), 20, 36e5)) return res.status(429).json({ error: 'Too many sign-in requests. Please wait a few minutes and try again.' });
    const token = crypto.randomBytes(32).toString('base64url');
    await store.saveToken(sha256(token), email, new Date(Date.now() + TOKEN_MIN * 6e4));
    const link = `${baseUrl(req)}/auth/verify?token=${token}`;
    try { await mail.magicLink(email, link); }
    catch (e) { console.error('Magic link email failed:', e.message); return res.status(502).json({ error: 'Could not send the email right now. Please try again.' }); }
    store.pruneTokens().catch(() => {});
    res.json({ ok: true });
  }));

  app.get('/auth/verify', wrapA(async (req, res) => {
    const token = String(req.query.token || '');
    const email = token ? await store.consumeToken(sha256(token)) : null;
    if (!email) return res.redirect('/account?error=link');
    let user = await store.getUserByEmail(email);
    if (!user) user = await store.createUser(email);
    user = await store.updateUser(user.id, { last_login_at: new Date().toISOString() });
    if (!user.welcomed) {
      await store.updateUser(user.id, { welcomed: true });
      mail.welcome(email, baseUrl(req)).catch(e => console.error('Welcome email failed:', e.message));
    }
    res.cookie(COOKIE, makeSession(user.id), cookieOpts());
    res.redirect('/account');
  }));

  app.post('/api/auth/logout', (req, res) => { const { maxAge, ...o } = cookieOpts(); res.clearCookie(COOKIE, o); res.json({ ok: true }); });

  app.get('/api/me', wrapA(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const settings = req.user && req.user.pro ? await store.getSettings(req.user.id) : null;
    res.json({ user: publicUser(req.user), usage: await usageInfo(req, req.user), settings });
  }));

  app.put('/api/settings', needUser, wrapA(async (req, res) => {
    if (!req.user.pro) return res.status(403).json({ error: 'Saved business profile is a Pro feature.' });
    const b = req.body || {};
    const s = {
      businessName: String(b.businessName || '').slice(0, 80).trim(),
      businessType: String(b.businessType || '').slice(0, 60).trim(),
      tone: TONES.includes(b.tone) ? b.tone : 'warm',
      length: LENGTHS.includes(b.length) ? b.length : 'medium',
    };
    await store.saveSettings(req.user.id, s);
    res.json({ ok: true, settings: s });
  }));

  app.get('/api/replies', needUser, wrapA(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ replies: await store.listReplies(req.user.id, 20) });
  }));

  // ---- generate ----
  const sampleCache = new Map();
  app.post('/api/generate', wrapA(async (req, res) => {
    const b = req.body || {};
    const review = String(b.review || '').trim().slice(0, 3000);
    if (review.length < 3) return res.status(400).json({ error: 'Please paste a review.' });
    const user = req.user, limit = limitFor(user);
    // Guide-page sample reviews are free (fixed texts only, cached) so trying the sample doesn't burn a free reply.
    if (b.sample === true && SAMPLE_REVIEWS.has(review)) {
      const tone = TONES.includes(b.tone) ? b.tone : 'warm', rating = [1, 2, 3, 4, 5].includes(Number(b.rating)) ? Number(b.rating) : null;
      const key = review + '|' + rating + '|' + tone;
      let out = sampleCache.get(key);
      if (!out) {
        const o = { review, rating, businessName: '', businessType: '', tone, length: 'medium', city: '', service: '' };
        try { const r = await llmReplies(o); if (r && r.length) { out = { source: 'llm', replies: r }; sampleCache.set(key, out); } }
        catch (e) { console.error('LLM failed for sample, falling back:', e.message); }
        if (!out) out = { source: 'template', ...generateTemplates(o) };
      }
      const used = await store.getUsage(subjectFor(req, user), today());
      const usage = { used, limit: Number.isFinite(limit) ? limit : null, remaining: Number.isFinite(limit) ? Math.max(0, limit - used) : null };
      return res.json({ ...out, usage, sample: true });
    }
    const n = await store.incrUsage(subjectFor(req, user), today(), limit);
    const usage = n === null ? { used: limit, limit, remaining: 0 } : { used: n, limit: Number.isFinite(limit) ? limit : null, remaining: Number.isFinite(limit) ? Math.max(0, limit - n) : null };
    if (Number.isFinite(limit)) { res.set('X-RateLimit-Limit', String(limit)); res.set('X-RateLimit-Remaining', String(usage.remaining)); }
    if (n === null) {
      const error = user
        ? `You have used your ${limit} free replies today. Go Pro for unlimited replies.`
        : `You have used your ${limit} free replies today. Create a free account for ${FREE_LIMIT} a day, or go Pro for unlimited.`;
      return res.status(429).json({ error, usage, signedIn: !!user });
    }
    const o = {
      review,
      rating: [1, 2, 3, 4, 5].includes(Number(b.rating)) ? Number(b.rating) : null,
      businessName: String(b.businessName || '').slice(0, 80).trim(),
      businessType: String(b.businessType || '').slice(0, 60).trim(),
      tone: TONES.includes(b.tone) ? b.tone : 'warm',
      length: LENGTHS.includes(b.length) ? b.length : 'medium',
      city: String(b.city || '').replace(/[\r\n"]/g, ' ').slice(0, 60).trim(),
      service: String(b.service || '').replace(/[\r\n"]/g, ' ').slice(0, 60).trim(),
    };
    let out = null;
    try { const r = await llmReplies(o); if (r && r.length) out = { source: 'llm', replies: r }; }
    catch (e) { console.error('LLM failed, falling back:', e.message); }
    if (!out) out = { source: 'template', ...generateTemplates(o) };
    if (user && user.pro) store.addReply(user.id, { review, rating: o.rating, tone: o.tone, length: o.length, replies: out.replies }).catch(e => console.error('Save reply failed:', e.message));
    res.json({ ...out, usage });
  }));

  // ---- free reply grader (separate per-IP throttle, does not use generator quota) ----
  app.post('/api/grade', wrapA(async (req, res) => {
    const b = req.body || {};
    const review = String(b.review || '').trim().slice(0, 3000), reply = String(b.reply || '').trim().slice(0, 3000);
    if (review.length < 3 || reply.length < 3) return res.status(400).json({ error: 'Please paste both the review and your reply.' });
    if (!allow('g:' + clientIp(req), Number(process.env.GRADE_HOURLY_LIMIT) || 20, 36e5)) return res.status(429).json({ error: 'Too many grades this hour. Please try again later.' });
    const rating = [1, 2, 3, 4, 5].includes(Number(b.rating)) ? Number(b.rating) : null;
    let out = null;
    try { const g = await llmGrade(review, reply, rating); if (g) out = { source: 'llm', ...g }; }
    catch (e) { console.error('LLM grade failed, falling back:', e.message); }
    if (!out) out = { source: 'heuristic', ...gradeHeuristic(review, reply, rating) };
    res.json(out);
  }));

  // ---- billing ----
  app.post('/api/billing/checkout', needUser, wrapA(async (req, res) => {
    const u = req.user;
    if (u.pro) return res.json({ url: '/account' });
    if (!stripe || !process.env.STRIPE_PRICE_ID) {
      const url = `${PAYMENT_LINK}?prefilled_email=${encodeURIComponent(u.email)}&client_reference_id=${encodeURIComponent(u.id)}`;
      return res.json({ url });
    }
    const base = process.env.APP_URL || SITE;
    // Founding Member offer: pre-apply FOUNDER while it's active (default for all checkouts, or a ?promo= / body.promo code).
    // Falls back to allow_promotion_codes if the code is exhausted/inactive or the lookup fails.
    const promoParam = String((req.body && req.body.promo) || req.query.promo || 'FOUNDER').trim().toUpperCase();
    let promo = { allow_promotion_codes: true };
    if (promoParam && promoParam !== 'NONE' && /^[A-Z0-9_-]{1,40}$/.test(promoParam)) {
      try {
        const found = await stripe.promotionCodes.list({ code: promoParam, active: true, limit: 1 });
        const pc = found && found.data && found.data[0];
        if (pc && (!pc.max_redemptions || pc.times_redeemed < pc.max_redemptions)) promo = { discounts: [{ promotion_code: pc.id }] };
      } catch (e) { console.error('Promotion code lookup failed:', e.message); }
    }
    const s = await stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
      ...(u.stripe_customer_id ? { customer: u.stripe_customer_id } : { customer_email: u.email }),
      client_reference_id: u.id,
      subscription_data: { metadata: { user_id: u.id } },
      ...promo,
      success_url: `${base}/account?welcome=1`,
      cancel_url: `${base}/#pricing`,
    });
    res.json({ url: s.url });
  }));

  app.post('/api/billing/portal', needUser, wrapA(async (req, res) => {
    if (!stripe) return res.status(503).json({ error: 'Billing is not configured yet. Email us and we will help.' });
    if (!req.user.stripe_customer_id) return res.status(400).json({ error: 'No billing account yet.' });
    const s = await stripe.billingPortal.sessions.create({ customer: req.user.stripe_customer_id, return_url: `${process.env.APP_URL || SITE}/account` });
    res.json({ url: s.url });
  }));

  // ---- newsletter ----
  app.post('/api/subscribe', async (req, res) => {
    const email = cleanEmail((req.body || {}).email);
    if (!validEmail(email)) return res.status(400).json({ error: 'Please enter a valid email.' });
    if (process.env.BUTTONDOWN_API_KEY) {
      try { await buttondownSubscribe(email, clientIp(req)); return res.json({ ok: true }); }
      catch (e) { console.error('Buttondown subscribe failed, saving locally:', e.message); }
    }
    try { saveLocal(email); } catch (e) { console.error('Local subscriber save failed:', e.message); return res.status(500).json({ error: 'Could not subscribe right now. Please try again.' }); }
    res.json({ ok: true });
  });

  // ---- admin outreach (Bearer ADMIN_TOKEN; 404 when unset; dry run unless ?send=true) ----
  const OUTREACH_FROM = 'Brad at ReviewLoom AI <hello@reviewloomai.com>';
  const OUTREACH_REPLY_TO = 'hello@reviewloomai.com';
  const adminAuth = (req, res, next) => {
    const token = process.env.ADMIN_TOKEN;
    if (!token) return res.status(404).json({ error: 'Not found' });
    const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
    const a = crypto.createHash('sha256').update(m ? m[1] : '').digest();
    const b = crypto.createHash('sha256').update(token).digest();
    if (!m || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Unauthorized' });
    next();
  };
  app.post('/admin/outreach', adminAuth, wrapA(async (req, res) => {
    const list = req.body;
    if (!Array.isArray(list) || !list.length) return res.status(400).json({ error: 'Body must be a non-empty JSON array of {to, subject, body}.' });
    if (list.length > 20) return res.status(400).json({ error: 'At most 20 emails per call.' });
    const emailRe = /^[^\s@<>,]+@[^\s@<>,]+\.[^\s@<>,]+$/;
    for (const [i, e] of list.entries()) {
      if (!e || typeof e.to !== 'string' || !emailRe.test(e.to.trim()) || typeof e.subject !== 'string' || !e.subject.trim() || /[\r\n]/.test(e.subject) || typeof e.body !== 'string' || !e.body.trim())
        return res.status(400).json({ error: `Item ${i}: need valid to, single-line subject, and non-empty plain text body.` });
    }
    const send = req.query.send === 'true';
    const msgs = list.map(e => ({ to: e.to.trim(), subject: e.subject.trim(), text: e.body, from: OUTREACH_FROM, replyTo: OUTREACH_REPLY_TO }));
    if (!send) return res.json({ dryRun: true, count: msgs.length, previews: msgs.map(({ to, subject, text, from, replyTo }) => ({ from, replyTo, to, subject, body: text })) });
    const delay = Number(process.env.OUTREACH_DELAY_MS ?? 2000);
    const results = [];
    for (const [i, m] of msgs.entries()) {
      if (i > 0) await new Promise(r => setTimeout(r, delay));
      try { const r = await mail.sendMail(m); results.push({ to: m.to, ok: true, id: r && r.id ? r.id : null, dev: !!(r && r.dev) }); }
      catch (err) { results.push({ to: m.to, ok: false, error: err.message }); }
    }
    res.json({ dryRun: false, count: results.length, results });
  }));

  // ---- first-party event tracking (no IPs or user agents stored) ----
  const EVENTS = ['landing_view', 'engaged', 'generator_view', 'generator_jump', 'generator_start', 'generator_use', 'generator_limit', 'generator_error', 'signup_start', 'pro_click', 'newsletter_optin'];
  const tag = (v, n = 80) => { const t = String(v == null ? '' : v).replace(/[^\w.\-\/ +]/g, '').trim().slice(0, n); return t || null; };
  // Some mail clients mangle quoted-printable links, so ?src=outreach-x arrives as ?src=3Doutreach-x; fold those back.
  const srcTag = v => tag(String(v == null ? '' : v).replace(/^(?:=|3D)+(?=outreach-)/i, ''), 60);
  app.post('/api/event', wrapA(async (req, res) => {
    const b = req.body || {};
    if (!EVENTS.includes(b.name)) return res.status(400).json({ error: 'Unknown event.' });
    if (!allow('ev:' + clientIp(req), 300, 36e5)) return res.status(429).json({ error: 'Too many events.' });
    let page = String(b.page || '').split(/[?#]/)[0];
    if (!page.startsWith('/')) page = '/';
    await store.addEvent({ name: b.name, page: tag(page, 200), src: srcTag(b.src), utm_source: tag(b.utm_source), utm_medium: tag(b.utm_medium), utm_campaign: tag(b.utm_campaign), sid: /^[a-z0-9]{8,32}$/i.test(String(b.sid || '')) ? String(b.sid) : null });
    res.status(204).end();
  }));
  app.get('/admin/funnel', adminAuth, wrapA(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const out = { generated_at: new Date().toISOString(), events: EVENTS, windows: {} };
    for (const d of [1, 7, 30]) {
      const rows = await store.funnel(d), totals = Object.fromEntries(EVENTS.map(e => [e, 0])), bySrc = {};
      for (const r of rows) { totals[r.name] = (totals[r.name] || 0) + r.count; const k = srcTag(r.src) || '(none)'; (bySrc[k] = bySrc[k] || {})[r.name] = ((bySrc[k] || {})[r.name] || 0) + r.count; }
      // by_page: which pages visitors land on and where they convert (top 25 pages by total events).
      const byPage = {};
      for (const r of await store.funnelPages(d)) { const k = r.page || '(none)'; (byPage[k] = byPage[k] || {})[r.name] = r.count; }
      const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
      const topPages = Object.fromEntries(Object.entries(byPage).sort((a, b) => sum(b[1]) - sum(a[1])).slice(0, 25));
      // sessions: group events by track.js's random per-tab sid so one JS-running crawler that walks every guide
      // (10+ page views in one session) doesn't read as dozens of visitors. Events sent before sid existed are excluded.
      const sess = {}, meta = {};
      for (const r of await store.funnelSessions(d)) {
        (sess[r.sid] = sess[r.sid] || {})[r.name] = r.count;
        const m = meta[r.sid] = meta[r.sid] || { hour: Number(r.hour), page: r.page };
        if (r.name === 'landing_view' && r.page) m.page = r.page;
        if (Number(r.hour) < m.hour) m.hour = Number(r.hour);
      }
      // burst_like: a crawler that opens every guide in a fresh tab gets a new sid per page, so it reads as many
      // one-page "human" sessions. Flag hours where 6+ one-page sessions hit 6+ different non-homepage pages.
      const byHour = {};
      for (const [sid, s] of Object.entries(sess)) if ((s.landing_view || 0) === 1 && meta[sid].page && meta[sid].page !== '/') (byHour[meta[sid].hour] = byHour[meta[sid].hour] || []).push(sid);
      const burstSids = new Set(), burstHours = [];
      for (const [h, sids] of Object.entries(byHour)) if (sids.length >= 6 && new Set(sids.map(x => meta[x].page)).size >= 6) { burstHours.push(new Date(Number(h) * 1000).toISOString().slice(0, 13) + ':00Z'); sids.forEach(x => burstSids.add(x)); }
      const ents = Object.entries(sess), crawl = ents.filter(([, s]) => (s.landing_view || 0) >= 10).map(e => e[1]);
      const burst = ents.filter(([sid, s]) => (s.landing_view || 0) < 10 && burstSids.has(sid)).map(e => e[1]);
      const human = ents.filter(([sid, s]) => (s.landing_view || 0) < 10 && !burstSids.has(sid)).map(e => e[1]);
      const humanTotals = Object.fromEntries(EVENTS.map(e => [e, human.reduce((a, s) => a + (s[e] || 0), 0)]));
      const sessions = { total: ents.length, crawler_like: crawl.length, crawler_like_page_views: crawl.reduce((a, s) => a + (s.landing_view || 0), 0), burst_like: burst.length, burst_hours: burstHours.sort(), human_like: human.length, human_like_totals: humanTotals };
      out.windows[d + 'd'] = { totals, by_src: bySrc, by_page: topPages, sessions };
    }
    res.json(out);
  }));

  app.get('/healthz', (_, res) => res.json({ ok: true, llm: !!(process.env.XAI_API_KEY || process.env.OPENAI_API_KEY), store: store.kind }));

  app.use((err, req, res, next) => { console.error('Error:', err.message); if (res.headersSent) return next(err); res.status(500).json({ error: 'Something went wrong. Please try again.' }); });
  return app;
}

if (require.main === module) {
  const PORT = process.env.PORT || 3456;
  const HOST = process.env.HOST || (process.env.RENDER ? '0.0.0.0' : '127.0.0.1');
  const store = createStore();
  store.init().then(() => {
    createApp({ store }).listen(PORT, HOST, () => console.log(`ReviewLoom AI on http://${HOST}:${PORT} (store: ${store.kind})`));
  }).catch(e => { console.error('Store init failed:', e.message); process.exit(1); });
}

module.exports = { localSeoRule, createApp };
