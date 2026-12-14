// Run with: npm test. Uses the JSON file store in a temp dir, dev-mode email, and a mocked Stripe signature.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os'), fs = require('fs'), path = require('path');
for (const k of ['DATABASE_URL', 'RESEND_API_KEY', 'XAI_API_KEY', 'OPENAI_API_KEY', 'STRIPE_PRICE_ID', 'BUTTONDOWN_API_KEY', 'RENDER', 'APP_URL']) delete process.env[k];
process.env.SESSION_SECRET = 'test-secret';
process.env.STRIPE_WEBHOOK_SECRET = 'whsec_test123';
const Stripe = require('stripe');
const { createApp } = require('../server');
const { createStore } = require('../lib/store');
const mail = require('../lib/mail');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-'));
const PG = process.env.TEST_DATABASE_URL || '';
const store = createStore({ databaseUrl: PG, file: path.join(dir, 'store.json') });
const stripe = new Stripe('sk_test_dummy');
stripe.customers.retrieve = async id => ({ id, email: 'bymail@example.com' }); // no network in tests
let server, base;
const origLog = console.log; console.log = () => {}; // silence dev-mail output

test.before(async () => {
  await store.init();
  if (PG) { const { Client } = require('pg'); const c = new Client({ connectionString: PG }); await c.connect(); await c.query('TRUNCATE users, login_tokens, usage, replies, settings CASCADE'); await c.end(); } // test DB only
  server = createApp({ store, stripe }).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => { server.close(); await store.close(); console.log = origLog; fs.rmSync(dir, { recursive: true, force: true }); });

const req = (p, { method = 'GET', body, cookie, headers = {} } = {}) => fetch(base + p, {
  method, redirect: 'manual',
  headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
  body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
});
const gen = (cookie, headers) => req('/api/generate', { method: 'POST', cookie, headers, body: { review: 'Great coffee and friendly staff!', tone: 'warm' } });

async function signIn(email) {
  const r = await req('/api/auth/request', { method: 'POST', body: { email } });
  assert.strictEqual(r.status, 200);
  const m = mail.sent.filter(x => x.to === email.toLowerCase() && /sign-in link/.test(x.subject)).pop();
  const link = m.text.match(/https?:\/\/\S+\/auth\/verify\?token=\S+/)[0];
  const v = await fetch(link.replace(/^https?:\/\/[^/]+/, base), { redirect: 'manual' });
  assert.strictEqual(v.status, 302); assert.strictEqual(v.headers.get('location'), '/account');
  const sc = v.headers.get('set-cookie');
  assert.match(sc, /HttpOnly/i); assert.match(sc, /Max-Age=2592000/);
  return { cookie: sc.split(';')[0], link };
}

test('auth: request -> verify -> me -> logout; tokens single-use and hashed', async () => {
  const bad = await req('/api/auth/request', { method: 'POST', body: { email: 'nope' } });
  assert.strictEqual(bad.status, 400);
  const { cookie, link } = await signIn('Owner@Example.com');
  const me = await (await req('/api/me', { cookie })).json();
  assert.strictEqual(me.user.email, 'owner@example.com'); assert.strictEqual(me.user.plan, 'free');
  assert.deepStrictEqual(me.usage, { used: 0, limit: 5, remaining: 5 });
  // welcome email sent once
  assert.strictEqual(mail.sent.filter(x => x.to === 'owner@example.com' && x.subject === 'Welcome to ReviewLoom AI').length, 1);
  // reuse of link fails
  const again = await fetch(link.replace(/^https?:\/\/[^/]+/, base), { redirect: 'manual' });
  assert.strictEqual(again.headers.get('location'), '/account?error=link');
  // raw token not in store file
  const token = new URL(link).searchParams.get('token');
  if (!PG) assert.ok(!fs.readFileSync(path.join(dir, 'store.json'), 'utf8').includes(token));
  else assert.strictEqual(await store.consumeToken(token), null);
  // tampered cookie rejected
  const t = await (await req('/api/me', { cookie: cookie.slice(0, -2) + 'xx' })).json();
  assert.strictEqual(t.user, null);
  const lo = await req('/api/auth/logout', { method: 'POST', cookie });
  assert.match(lo.headers.get('set-cookie'), /rl_session=;/);
  // second sign-in: no second welcome
  await signIn('owner@example.com');
  assert.strictEqual(mail.sent.filter(x => x.subject === 'Welcome to ReviewLoom AI' && x.to === 'owner@example.com').length, 1);
});

test('auth: expired token rejected', async () => {
  const crypto = require('crypto');
  await store.saveToken(crypto.createHash('sha256').update('oldtok').digest('hex'), 'old@example.com', new Date(Date.now() - 1000));
  const r = await req('/auth/verify?token=oldtok');
  assert.strictEqual(r.headers.get('location'), '/account?error=link');
});

test('limits: anonymous 2/day by IP, x-rl-pro header ignored', async () => {
  for (let i = 0; i < 2; i++) { const r = await gen(undefined, { 'x-rl-pro': '1' }); assert.strictEqual(r.status, 200); const j = await r.json(); assert.strictEqual(j.replies.length, 3); assert.strictEqual(j.usage.remaining, 1 - i); }
  const r = await gen(undefined, { 'x-rl-pro': '1' }); assert.strictEqual(r.status, 429);
  assert.strictEqual((await r.json()).signedIn, false);
  const me = await (await req('/api/me')).json(); assert.deepStrictEqual(me.usage, { used: 2, limit: 2, remaining: 0 });
});

test('limits: signed-in free 5/day, Pro unlimited with history + settings', async () => {
  const { cookie } = await signIn('free@example.com');
  for (let i = 0; i < 5; i++) assert.strictEqual((await gen(cookie)).status, 200);
  assert.strictEqual((await gen(cookie)).status, 429);
  assert.strictEqual((await req('/api/settings', { method: 'PUT', cookie, body: { businessName: 'X' } })).status, 403);
  const u = await store.getUserByEmail('free@example.com');
  await store.updateUser(u.id, { pro: true });
  for (let i = 0; i < 3; i++) assert.strictEqual((await gen(cookie)).status, 200);
  const me = await (await req('/api/me', { cookie })).json();
  assert.strictEqual(me.user.plan, 'pro'); assert.strictEqual(me.usage.remaining, null); assert.strictEqual(me.usage.used, 8);
  const s = await req('/api/settings', { method: 'PUT', cookie, body: { businessName: 'Desert Bloom Cafe', businessType: 'cafe', tone: 'upbeat', length: 'short' } });
  assert.strictEqual(s.status, 200);
  assert.strictEqual((await (await req('/api/me', { cookie })).json()).settings.businessName, 'Desert Bloom Cafe');
  await new Promise(r => setTimeout(r, 50));
  const h = await (await req('/api/replies', { cookie })).json();
  assert.strictEqual(h.replies.length, 3); assert.strictEqual(h.replies[0].replies.length, 3);
  assert.strictEqual((await req('/api/replies')).status, 401);
});

test('billing: checkout falls back to payment link with prefilled email when no price', async () => {
  const { cookie } = await signIn('buyer@example.com');
  const j = await (await req('/api/billing/checkout', { method: 'POST', cookie })).json();
  assert.match(j.url, /^https:\/\/buy\.stripe\.com\/fZu8wOa3qbcx3lz2Le7Zu02\?prefilled_email=buyer%40example\.com&client_reference_id=/);
  assert.strictEqual((await req('/api/billing/checkout', { method: 'POST' })).status, 401);
});

const hook = (event, secret = 'whsec_test123') => {
  const payload = JSON.stringify(event);
  const sig = stripe.webhooks.generateTestHeaderString({ payload, secret });
  return req('/api/stripe/webhook', { method: 'POST', body: payload, headers: { 'Stripe-Signature': sig, 'Content-Type': 'application/json' } });
};

test('webhook: signature verification and pro lifecycle', async () => {
  const u = await store.getUserByEmail('buyer@example.com');
  const ev = { id: 'evt_1', type: 'checkout.session.completed', data: { object: { id: 'cs_1', client_reference_id: u.id, customer: 'cus_1', subscription: 'sub_1', customer_details: { email: 'buyer@example.com' } } } };
  assert.strictEqual((await hook(ev, 'whsec_wrong')).status, 400);
  assert.strictEqual((await req('/api/stripe/webhook', { method: 'POST', body: JSON.stringify(ev), headers: { 'Content-Type': 'application/json' } })).status, 400);
  assert.strictEqual((await store.getUserById(u.id)).pro, false);
  assert.strictEqual((await hook(ev)).status, 200);
  let x = await store.getUserById(u.id);
  assert.strictEqual(x.pro, true); assert.strictEqual(x.stripe_customer_id, 'cus_1');
  assert.strictEqual(mail.sent.filter(m => m.to === 'buyer@example.com' && /Pro/.test(m.subject)).length, 1);
  // past_due keeps pro, unpaid removes
  await hook({ id: 'evt_2', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'past_due', metadata: {} } } });
  assert.strictEqual((await store.getUserById(u.id)).pro, true);
  await hook({ id: 'evt_3', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'unpaid', metadata: {} } } });
  assert.strictEqual((await store.getUserById(u.id)).pro, false);
  await hook({ id: 'evt_4', type: 'customer.subscription.updated', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'active', metadata: {} } } });
  assert.strictEqual((await store.getUserById(u.id)).pro, true);
  assert.strictEqual(mail.sent.filter(m => m.to === 'buyer@example.com' && /Pro/.test(m.subject)).length, 1, 'pro welcome only once');
  await hook({ id: 'evt_5', type: 'customer.subscription.deleted', data: { object: { id: 'sub_1', customer: 'cus_1', status: 'canceled', metadata: {} } } });
  x = await store.getUserById(u.id); assert.strictEqual(x.pro, false); assert.strictEqual(x.subscription_status, 'canceled');
});

test('webhook: match by email (payment link, no client_reference_id) and by customer lookup', async () => {
  await signIn('linkbuyer@example.com');
  const r = await hook({ id: 'evt_6', type: 'checkout.session.completed', data: { object: { id: 'cs_2', customer: 'cus_2', subscription: 'sub_2', customer_details: { email: 'LinkBuyer@example.com' } } } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual((await store.getUserByEmail('linkbuyer@example.com')).pro, true);
  await signIn('bymail@example.com'); // no stripe_customer_id yet; resolved via mocked customers.retrieve
  await hook({ id: 'evt_7', type: 'customer.subscription.updated', data: { object: { id: 'sub_3', customer: 'cus_3', status: 'active', metadata: {} } } });
  const x = await store.getUserByEmail('bymail@example.com'); assert.strictEqual(x.pro, true); assert.strictEqual(x.stripe_customer_id, 'cus_3');
});

test('static routes and health', async () => {
  for (const p of ['/', '/account', '/privacy.html', '/app.js', '/account.js']) assert.strictEqual((await req(p)).status, 200, p);
  const h = await (await req('/healthz')).json(); assert.strictEqual(h.store, PG ? 'postgres' : 'file');
  const idx = await (await req('/')).text(); assert.ok(!idx.includes('x-rl-pro') && !/X-RL-Pro/.test(await (await req('/app.js')).text()));
  assert.ok(!(await (await req('/app.js')).text()).includes('rr_pro'));
});

test('grader: validates input and returns score + tips', async () => {
  const bad = await req('/api/grade', { method: 'POST', body: { review: 'x' } });
  assert.strictEqual(bad.status, 400);
  const r = await req('/api/grade', { method: 'POST', body: { rating: 1, review: 'The technician was late and rude.', reply: 'Thanks.' } });
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  assert.strictEqual(j.source, 'heuristic'); assert.ok(j.score >= 0 && j.score <= 100); assert.ok(j.tips.length > 0);
  const good = await (await req('/api/grade', { method: 'POST', body: { rating: 1, review: 'The technician was late and rude.', reply: 'Thank you for telling us, and I am sorry our technician arrived late and was rude. That is not how we treat customers. Please call me at (555) 123-4567 so I can make this right. – Dana, Owner' } })).json();
  assert.ok(good.score > j.score);
});

test('new SEO and tool pages load', async () => {
  for (const p of ['/dentist-review-response-examples.html', '/contractor-review-response-examples.html', '/auto-repair-review-response-examples.html', '/salon-spa-review-response-examples.html', '/pet-grooming-review-response-examples.html', '/review-response-grader.html', '/hotel-review-response-examples.html']) {
    const r = await req(p); assert.strictEqual(r.status, 200, p); assert.match(await r.text(), /ReviewLoom AI/);
  }
});

test('admin outreach: auth, dry run, cap, send', async () => {
  const items = [{ to: 'a@example.com', subject: 'Hi', body: 'Hello there' }, { to: 'b@example.com', subject: 'Yo', body: 'Second' }];
  const post = (q, headers, body = items) => req('/admin/outreach' + q, { method: 'POST', headers, body });
  delete process.env.ADMIN_TOKEN;
  assert.strictEqual((await post('', { Authorization: 'Bearer x' })).status, 404);
  process.env.ADMIN_TOKEN = 'tok-' + 'a'.repeat(40);
  process.env.OUTREACH_DELAY_MS = '5';
  const auth = { Authorization: 'Bearer ' + process.env.ADMIN_TOKEN };
  assert.strictEqual((await post('', {})).status, 401);
  assert.strictEqual((await post('', { Authorization: 'Bearer wrong' })).status, 401);
  const before = mail.sent.length;
  let r = await post('', auth); assert.strictEqual(r.status, 200);
  let j = await r.json();
  assert.strictEqual(j.dryRun, true); assert.strictEqual(j.previews.length, 2);
  assert.strictEqual(j.previews[0].from, 'Brad at ReviewLoom AI <hello@reviewloomai.com>');
  assert.strictEqual(j.previews[0].replyTo, 'hello@reviewloomai.com');
  assert.strictEqual(mail.sent.length, before);
  assert.strictEqual((await post('', auth, Array(21).fill(items[0]))).status, 400);
  assert.strictEqual((await post('', auth, [{ to: 'bad', subject: 's', body: 'b' }])).status, 400);
  assert.strictEqual((await post('', auth, { to: 'a@example.com' })).status, 400);
  r = await post('?send=true', auth); j = await r.json();
  assert.strictEqual(j.dryRun, false); assert.strictEqual(j.results.length, 2);
  assert.ok(j.results.every(x => x.ok));
  const last = mail.sent.slice(-2);
  assert.deepStrictEqual(last.map(x => x.to), ['a@example.com', 'b@example.com']);
  assert.strictEqual(last[0].replyTo, 'hello@reviewloomai.com');
  delete process.env.ADMIN_TOKEN;
});

test('local SEO: city and service appear once in template replies and in the prompt rule', async () => {
  const { cookie } = await signIn('localseo@example.com');
  const r = await req('/api/generate', { method: 'POST', cookie, body: { review: 'Great service, friendly tech fixed our AC fast!', rating: 5, tone: 'warm', city: 'Surprise, AZ', service: 'AC repair' } });
  const j = await r.json();
  assert.strictEqual(r.status, 200);
  assert.strictEqual(j.replies.length, 3);
  for (const t of j.replies) { assert.strictEqual(t.split('Surprise, AZ').length - 1, 1); assert.strictEqual(t.split('AC repair').length - 1, 1); }
  const { localSeoRule } = require('../server');
  assert.strictEqual(localSeoRule({}), '');
  assert.match(localSeoRule({ city: 'Mesa', service: 'plumbing' }), /exactly once/);
  const { generateTemplates } = require('../lib/templates');
  const plain = generateTemplates({ review: 'Great place', tone: 'warm', length: 'medium' });
  assert.strictEqual(plain.replies.length, 3);
  const cityOnly = generateTemplates({ review: 'Terrible and slow', tone: 'warm', length: 'short', city: 'Mesa' });
  assert.ok(cityOnly.replies.every(t => t.split('Mesa').length - 1 === 1));
});

test('review link generator: Place ID extraction, link, templates, page', async () => {
  const { extractPlaceId, reviewLink, templates } = require('../public/review-link.js');
  const id = 'ChIJN1t_tDeuEmsRUsoyG83frY4';
  assert.strictEqual(extractPlaceId(id), id);
  assert.strictEqual(extractPlaceId(`https://www.google.com/maps/search/?api=1&query=x&query_place_id=${id}`), id);
  assert.strictEqual(extractPlaceId(`https://www.google.com/maps/place/?q=place_id:${id}`), id);
  assert.strictEqual(extractPlaceId('https://maps.app.goo.gl/abc'), null);
  assert.strictEqual(reviewLink(id), `https://search.google.com/local/writereview?placeid=${id}`);
  assert.match(templates('Desert Bloom', 'L').sms, /Desert Bloom.*L$/);
  const r = await req('/google-review-link-generator.html');
  assert.strictEqual(r.status, 200);
  const h = await r.text();
  assert.match(h, /FAQPage/); assert.match(h, /how-to-ask-customers-for-google-reviews/); assert.match(h, /vendor\/qrcode\.js/);
  assert.match(await (await req('/sitemap.xml')).text(), /google-review-link-generator/);
});

test('homepage Pro pricing copy matches the founder offer', async () => {
  const html = await (await req('/')).text();
  assert.match(html, /<s class="was">\$9<\/s> \$5/);
  assert.match(html, /Founder price, first 25 users/);
  assert.match(html, /Go Pro for \$5\/mo/);
  assert.doesNotMatch(html, /Go Pro for \$9/);
  assert.match(html, /code FOUNDER/);
});

test('homepage has a before/after example and a Try an example button', async () => {
  const html = await (await req('/')).text();
  assert.match(html, /class="sample"/);
  assert.match(html, /id="exampleBtn"/);
  assert.match(await (await req('/app.js')).text(), /EXAMPLE_REVIEW/);
});

test('homepage trust signals under the generator', async () => {
  const html = await (await req('/')).text();
  assert.match(html, /class="trust"/);
  assert.match(html, /2 free replies, no signup/);
  assert.match(html, /Made in the USA/);
  assert.doesNotMatch(html, /Made in Surprise/);
});

test('generator is simplified: review + tone visible, other fields under More options', async () => {
  const html = await (await req('/')).text();
  const more = html.slice(html.indexOf('<details class="more">'), html.indexOf('</details>', html.indexOf('<details class="more">')));
  for (const id of ['length', 'rating', 'businessName', 'businessType', 'city', 'service']) assert.ok(more.includes(`id="${id}"`), id + ' in More options');
  assert.ok(!more.includes('id="tone"') && !more.includes('id="review"'));
  assert.ok(html.indexOf('id="generator"') < html.indexOf('id="how"'), 'generator near the top');
  assert.match(html, /btn btn-lg" id="genBtn"/);
});

test('every page shares the same nav and a column footer', async () => {
  const pages = fs.readdirSync(path.join(__dirname, '..', 'public')).filter(f => f.endsWith('.html'));
  let nav0;
  for (const f of pages) {
    const html = fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
    const nav = html.match(/<header class="nav">[\s\S]*?<\/header>/)[0];
    nav0 = nav0 || nav; assert.strictEqual(nav, nav0, f + ' nav');
    for (const h of ['Guides', 'Examples', 'Free tools', 'Company']) assert.ok(html.includes(`<h4>${h}</h4>`), f + ' footer ' + h);
  }
});

test('Pro card is highlighted with Most popular badge', async () => {
  const html = await (await req('/')).text();
  assert.match(html, /class="card hl pro"><span class="badge">Most popular<\/span>/);
});

test('guide pages have a sticky mobile CTA to the generator; homepage does not', async () => {
  const g = await (await req('/how-to-respond-to-google-reviews.html')).text();
  assert.match(g, /class="sticky-cta" href="\/#generator">Write my reply free</);
  assert.doesNotMatch(await (await req('/')).text(), /sticky-cta/);
});

test('events: POST /api/event stores allowed events; /admin/funnel counts by event and src', async () => {
  process.env.ADMIN_TOKEN = 'admin-test-token';
  const bad = await req('/api/event', { method: 'POST', body: { name: 'evil' } });
  assert.strictEqual(bad.status, 400);
  for (const name of ['landing_view', 'landing_view', 'engaged', 'generator_view', 'generator_jump', 'generator_start', 'generator_use', 'generator_limit', 'generator_error', 'pro_click'])
    assert.strictEqual((await req('/api/event', { method: 'POST', body: { name, page: '/google-review-replies-for-auto-shops.html?x=1', src: 'auto-shops', utm_source: 'x<script>' } })).status, 204);
  await req('/api/event', { method: 'POST', body: { name: 'signup_start', page: '/account' } });
  assert.strictEqual((await req('/admin/funnel')).status, 401);
  const r = await req('/admin/funnel', { headers: { Authorization: 'Bearer admin-test-token' } });
  assert.strictEqual(r.status, 200);
  const j = await r.json();
  for (const w of ['1d', '7d', '30d']) assert.ok(j.windows[w]);
  assert.strictEqual(j.windows['1d'].totals.landing_view, 2);
  assert.strictEqual(j.windows['30d'].by_src['auto-shops'].generator_use, 1);
  assert.strictEqual(j.windows['1d'].totals.engaged, 1);
  assert.strictEqual(j.windows['1d'].totals.generator_start, 1);
  assert.strictEqual(j.windows['1d'].totals.generator_jump, 1);
  assert.strictEqual(j.windows['1d'].totals.generator_view, 1);
  assert.strictEqual(j.windows['1d'].totals.generator_limit, 1);
  assert.strictEqual(j.windows['1d'].totals.generator_error, 1);
  assert.strictEqual(j.windows['7d'].by_src['(none)'].signup_start, 1);
  assert.strictEqual(j.windows['1d'].by_page['/google-review-replies-for-auto-shops.html'].landing_view, 2);
  assert.strictEqual(j.windows['1d'].by_page['/google-review-replies-for-auto-shops.html'].generator_use, 1);
  assert.strictEqual(j.windows['7d'].by_page['/account'].signup_start, 1);
  // sessions: one sid walking 12 pages is crawler-like; a 2-page sid with a generator_use is human-like.
  for (let i = 0; i < 12; i++) await req('/api/event', { method: 'POST', body: { name: 'landing_view', page: '/p' + i + '.html', sid: 'crawler0001' } });
  for (const name of ['landing_view', 'landing_view', 'generator_use']) await req('/api/event', { method: 'POST', body: { name, page: '/', sid: 'human00001' } });
  await req('/api/event', { method: 'POST', body: { name: 'landing_view', page: '/', sid: 'bad sid!' } });
  const s1 = (await (await req('/admin/funnel', { headers: { Authorization: 'Bearer admin-test-token' } })).json()).windows['1d'].sessions;
  assert.strictEqual(s1.total, 2);
  assert.strictEqual(s1.crawler_like, 1);
  assert.strictEqual(s1.crawler_like_page_views, 12);
  assert.strictEqual(s1.human_like_totals.landing_view, 2);
  assert.strictEqual(s1.human_like_totals.generator_use, 1);
  assert.strictEqual(s1.burst_like, 0);
  // burst: 7 fresh one-page sids on 7 different guides in the same hour read as one crawler, not 7 humans.
  for (let i = 0; i < 7; i++) for (const name of ['landing_view', 'engaged']) await req('/api/event', { method: 'POST', body: { name, page: '/g' + i + '.html', sid: 'burst0000' + i } });
  const s2 = (await (await req('/admin/funnel', { headers: { Authorization: 'Bearer admin-test-token' } })).json()).windows['1d'].sessions;
  assert.strictEqual(s2.burst_like, 7);
  assert.strictEqual(s2.burst_hours.length, 1);
  assert.strictEqual(s2.human_like, 1);
  assert.strictEqual(s2.human_like_totals.landing_view, 2);
  const raw = JSON.stringify(await store.funnel(1));
  assert.doesNotMatch(raw, /127\.0\.0\.1|node/);
});

test('auto-shop landing page: served, FAQ schema, tracking, sitemap', async () => {
  const r = await req('/google-review-replies-for-auto-shops.html');
  assert.strictEqual(r.status, 200);
  const h = await r.text();
  assert.match(h, /FAQPage/); assert.match(h, /Why not just use ChatGPT\?/);
  assert.match(h, /\?src=auto-shops#generator/); assert.match(h, /FOUNDER/); assert.match(h, /track\.js/);
  assert.match(await (await req('/sitemap.xml')).text(), /google-review-replies-for-auto-shops/);
  assert.strictEqual((await req('/track.js')).status, 200);
});

test('behind Render proxy, anonymous quota keys on CF-Connecting-IP, not the rotating proxy hop', async () => {
  process.env.RENDER = 'true';
  const s2 = createApp({ store, stripe }).listen(0, '127.0.0.1');
  delete process.env.RENDER;
  await new Promise(r => s2.once('listening', r));
  const b2 = `http://127.0.0.1:${s2.address().port}`;
  const g = (ip, hop) => fetch(b2 + '/api/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip, 'X-Forwarded-For': hop }, body: JSON.stringify({ review: 'Lovely service, thanks!' }) });
  try {
    assert.strictEqual((await g('203.0.113.77', '10.0.0.1')).status, 200);
    assert.strictEqual((await g('203.0.113.77', '10.0.0.2')).status, 200);
    assert.strictEqual((await g('203.0.113.77', '10.0.0.3')).status, 429);
    assert.strictEqual((await g('203.0.113.78', '10.0.0.3')).status, 200);
  } finally { s2.close(); }
});

test('llms.txt: served as text, names ReviewLoom AI, links only to real pages', async () => {
  const r = await req('/llms.txt');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /text\/plain/);
  const body = await r.text();
  assert.match(body, /^# ReviewLoom AI\n/);
  const fs = require('fs'), path = require('path');
  const links = [...body.matchAll(/\]\(https:\/\/reviewloomai\.com\/([^)#]*)/g)].map(m => m[1]).filter(Boolean);
  assert.ok(links.length > 20);
  for (const l of links) assert.ok(fs.existsSync(path.join(__dirname, '..', 'public', l)), 'missing page ' + l);
});

test('generate: guide sample reviews are free and do not use quota; other text with sample:true does', async () => {
  const { cookie } = await signIn('sampler@example.com');
  const text = [...require('../lib/samples')][0];
  for (let i = 0; i < 3; i++) {
    const r = await req('/api/generate', { method: 'POST', cookie, body: { sample: true, review: text, rating: 5, tone: 'warm' } });
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.strictEqual(j.sample, true); assert.ok(j.replies.length >= 1); assert.strictEqual(j.usage.used, 0);
  }
  const own = await (await req('/api/generate', { method: 'POST', cookie, body: { sample: true, review: 'My own review text here', tone: 'warm' } })).json();
  assert.strictEqual(own.sample, undefined); assert.strictEqual(own.usage.used, 1);
});
