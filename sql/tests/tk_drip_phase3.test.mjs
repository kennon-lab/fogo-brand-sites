// PGlite behaviour test for sql/tk_drip_phase3.sql (on top of phase1 + the dup fix). PGlite
// isn't a project dependency: install it outside the repo and point PGLITE at it, e.g.
//   (cd /tmp/pg && npm i @electric-sql/pglite@0.2.17)
//   PGLITE=/tmp/pg/node_modules/@electric-sql/pglite/dist/index.js node sql/tests/tk_drip_phase3.test.mjs
// Uses fake roles and a stub bronze.attribution_links; never touches a real database.
const { PGlite } = await import(process.env.PGLITE ?? '@electric-sql/pglite');
process.on('uncaughtException', e => { console.error('ERR', e.message, e.detail ?? ''); process.exit(1); });
import fs from 'node:fs';
const R = new URL('../', import.meta.url).pathname;
const db = new PGlite();
const q = async (s) => (await db.query(s)).rows;
const one = async (s) => (await q(s))[0];
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exitCode = 1; } else console.log('ok', m); };
await db.exec(`create role service_role; create role anon; create role authenticated;
  create schema bronze; create table bronze.attribution_links(id bigserial, brand text, asin text, channel text, attribution_url text, campaign_name text, is_active boolean default true, created_at timestamptz default now());`);
for (const f of ['tk_dispenser_funnel_phase1.sql', 'tk_claim_address_dup_cancels_flow_b.sql', 'tk_drip_phase3.sql']) {
  try { await db.exec(fs.readFileSync(R + f, 'utf8')); console.log('applied', f); } catch (e) { console.error('apply failed', f, e.message); process.exit(1); }
}
const cols = await q(`select column_name from information_schema.columns where table_schema='marketing' and table_name='tk_claims' order by ordinal_position`);
console.log(cols.map(c=>c.column_name).join(','));
const steps = await q(`select column_name from information_schema.columns where table_schema='marketing' and table_name='tk_email_sends'`);
console.log(steps.map(c=>c.column_name).join(','));

// ---------- behaviour
const claim = async (email, over = '') => (await one(`insert into marketing.tk_claims
  (email, first_name, use_case, monthly_rolls_band, segment, consent_at, consent_text_version, claim_token_hash, status, completed_at, runout_at ${over ? ',' + over.split('=')[0] : ''})
  values ('${email}', 'Pat', 'shipping_ecommerce', '6_20', 'biz_core', now(), (select version from marketing.tk_consent_versions limit 1), md5(random()::text), 'approved', now(), current_date + 14 ${over ? ',' + over.split('=')[1] : ''})
  returning id`)).id;
const enroll = (id, flow) => q(`select marketing.tk_enroll('${id}', '${flow}')`);
const due = async (p = {}) => (await one(`select public.tk_drip_due('${JSON.stringify(p)}'::jsonb) as r`)).r;
const cfg = (k, v) => q(`update marketing.program_config set value = '${v}' where key = '${k}'`);

ok((await due()).state === 'disabled', 'off by default');
await cfg('drip_enabled', 'true');
await cfg('drip_sender', '{"from":null,"reply_to":null}'); // seed now carries support@; clear it to test the rail
ok((await due()).state === 'no_sender', 'no sender = no sends');
await cfg('drip_sender', '{"from":"Tape King <support@tapeking.com>","reply_to":"support@tapeking.com"}');
await cfg('drip_enabled', 'false');
await cfg('drip_test_recipients', '["test@fogobrands.com"]');

const a = await claim('test@fogobrands.com');
const b = await claim('real@customer.com');
await enroll(a, 'A'); await enroll(b, 'A');
// Make A1 due now for both; push one old row past max_overdue.
await q(`update marketing.tk_email_sends set scheduled_for = now() - interval '1 minute' where step_key = 'A1_all'`);
await q(`update marketing.tk_email_sends set scheduled_for = now() - interval '10 days' where step_key = 'A2_all' and claim_id = '${a}'`);

let r = await due({ ignore_window: true, dry_run: true });
ok(r.state === 'ok' && r.test_mode && r.sends.length === 1 && r.sends[0].email === 'test@fogobrands.com', 'test mode sends only to test recipients');
ok((await one(`select count(*)::int n from marketing.tk_email_sends where status <> 'scheduled'`)).n === 0, 'dry run changes nothing');
r = await due({ ignore_window: false, dry_run: true }); // dry: inside the window this would otherwise lock A1
ok(r.state === 'ok' || r.state === 'outside_window', 'window honoured without ignore_window (state ' + r.state + ')');
r = await due({ ignore_window: true });
ok(r.sends.length === 1 && r.sends[0].step_key === 'A1_all', 'picks the earliest due step');
ok((await one(`select status from marketing.tk_email_sends where claim_id='${a}' and step_key='A2_all'`)).status === 'skipped', 'overdue row skipped, not sent');
ok((await one(`select status from marketing.tk_email_sends where claim_id='${b}' and step_key='A1_all'`)).status === 'scheduled', 'non-test claim untouched in test mode');
const sid = r.sends[0].send_id;
ok((await due({ ignore_window: true })).sends.length === 0, 'locked row not picked twice');
await q(`select public.tk_drip_mark('${JSON.stringify({ results: [{ send_id: sid, ok: true, message_id: 'pm-1' }] })}'::jsonb)`);
ok((await one(`select status, postmark_message_id from marketing.tk_email_sends where id=${sid}`)).postmark_message_id === 'pm-1', 'mark records sent + message id');
await q(`update marketing.tk_email_sends set scheduled_for = now() - interval '1 minute' where step_key = 'A3_biz' and claim_id = '${a}'`);
ok((await due({ ignore_window: true })).sends.length === 0, 'no second email within 20 h');

// Stuck sending -> failed
await q(`update marketing.tk_email_sends set sent_at = now() - interval '2 days' where id=${sid}`);
r = await due({ ignore_window: true });
const s2 = r.sends[0].send_id;
await q(`update marketing.tk_email_sends set locked_at = now() - interval '20 minutes' where id=${s2}`);
await due({ ignore_window: true, dry_run: false });
ok((await one(`select status, error from marketing.tk_email_sends where id=${s2}`)).error === 'stuck_sending', 'stuck sending marked failed');

// Webhook: hard bounce by MessageID suppresses the claim
const ev = { RecordType: 'Bounce', Type: 'HardBounce', MessageID: 'pm-1', Email: 'test@fogobrands.com' };
let w = (await one(`select public.tk_postmark_event('${JSON.stringify(ev)}'::jsonb) r`)).r;
ok(w.result === 'ok', 'bounce accepted: ' + JSON.stringify(w));
ok((await one(`select unsubscribed_at is not null u from marketing.tk_claims where id='${a}'`)).u, 'hard bounce suppresses claim');
ok((await one(`select count(*)::int n from marketing.tk_email_sends where claim_id='${a}' and status='scheduled'`)).n === 0, 'remaining sends cancelled');
w = (await one(`select public.tk_postmark_event('${JSON.stringify(ev)}'::jsonb) r`)).r;
ok(w.result === 'duplicate', 'same payload stored once');
w = (await one(`select public.tk_postmark_event('{"RecordType":"Click","MessageID":"nope"}'::jsonb) r`)).r;
ok(w.effect === 'no_claim', 'unknown message → no_claim');

// Flow D re-arm and click stop
await cfg('drip_test_recipients', '[]'); await cfg('drip_enabled', 'true');
const c = await claim('d@customer.com');
await enroll(c, 'D');
await q(`update marketing.tk_email_sends set scheduled_for = now() - interval '1 minute' where claim_id='${c}'`);
// call outside window may yield outside_window in real-time; force window to all-day for the test
await cfg('send_window', '{"tz":"America/Chicago","weekdays":[1,2,3,4,5,6,7],"start":"00:00","end":"23:59"}');
r = await due(); console.log('live due', JSON.stringify({state: r.state, n: r.sends?.length}));
const d1 = r.sends.find((x) => x.email === 'd@customer.com');
ok(d1 && d1.flow === 'D', 'Flow D due');
await q(`select public.tk_drip_mark('${JSON.stringify({ results: [{ send_id: d1.send_id, ok: true, message_id: 'pm-d1' }] })}'::jsonb)`);
const nxt = await one(`select occurrence, scheduled_for > now() + interval '29 days' as later from marketing.tk_email_sends where claim_id='${c}' and status='scheduled'`);
ok(nxt && nxt.occurrence === 2 && nxt.later, 'Flow D re-armed ≥30 days out');
w = (await one(`select public.tk_postmark_event('{"RecordType":"Click","MessageID":"pm-d1","Recipient":"d@customer.com"}'::jsonb) r`)).r;
ok((await one(`select count(*)::int n from marketing.tk_email_sends where claim_id='${c}' and status='scheduled'`)).n === 0, 'click on D ends the loop: ' + JSON.stringify(w));
// Real customer b was never mailed in test mode, and its A1 is now picked in live mode
ok(r.sends.some((x) => x.email === 'real@customer.com'), 'live mode picks real claims');
// Grants
const g = await q(`select p.proname, has_function_privilege('anon', p.oid, 'execute') anon, has_function_privilege('service_role', p.oid, 'execute') svc from pg_proc p where p.proname in ('tk_drip_due','tk_drip_mark','tk_postmark_event')`);
ok(g.length === 3 && g.every((x) => !x.anon && x.svc), 'execute for service_role only');
// Links: drip tag beats site tag; other brands ignored
await q(`insert into bronze.attribution_links (brand, asin, channel, attribution_url, campaign_name) values
  ('Tape King','B071P27YFX','brand_site','https://amzn.to/site','fbs-tape-king-brand-site/site/B071P27YFX'),
  ('Tape King','B071P27YFX','tk_drip','https://amzn.to/drip','fbs-tape-king-tk-drip/drip/B071P27YFX'),
  ('Otis Classic','B000000000','brand_site','https://amzn.to/otis','x')`);
await q(`update marketing.tk_email_sends set status='scheduled', scheduled_for = now() - interval '1 minute', sent_at = null where claim_id='${b}' and step_key='A2_all'`);
await q(`update marketing.tk_email_sends set sent_at = now() - interval '2 days' where claim_id='${b}' and sent_at is not null`);
const L = (await due({ dry_run: true })).links;
ok(L['drip|B071P27YFX'] === 'https://amzn.to/drip' && L['B071P27YFX'] === 'https://amzn.to/site' && !L['B000000000'], 'links keyed drip|asin and asin, Tape King only');
