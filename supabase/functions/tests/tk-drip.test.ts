// Tests for tk-drip, tk-postmark-webhook and the drip TemplateModel. Network is mocked:
// the PostgREST RPCs and Postmark answer from fakeFetch(). `npm run test:functions`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readEnv } from '../_shared/http.ts';
import { ASIN, buildModel, type DripSend } from '../_shared/tk-drip-model.ts';
import { handle as drip, safeEqual, type DripEnv } from '../tk-drip/handler.ts';
import { handle as hook, type WebhookEnv } from '../tk-postmark-webhook/handler.ts';

const base = readEnv((k) => ({ SUPABASE_URL: 'https://db.test', SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_test' })[k]);
const denv: DripEnv = { ...base, postmarkToken: 'pm-token', dripSecret: 's3cret', stream: 'broadcast', postmarkApi: 'https://pm.test' };
const wenv: WebhookEnv = { ...base, user: 'pm', pass: 'hookpass' };

type Call = { url: string; body: any; headers: Record<string, string> };
function fakeFetch(answer: (url: string, body: any) => Response) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, body, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    return answer(url, body);
  }) as typeof fetch;
  return calls;
}

const send = (over: Partial<DripSend> = {}): DripSend => ({
  send_id: 7, claim_id: 'c-1', step_key: 'A3_case_math', occurrence: 1, flow: 'A',
  template_alias: 'tk-a3-case-math', attribution_tag: 'tk-drip-a3_case_math', email: 'pat@example.com',
  first_name: 'Pat', segment: 'biz_core', use_case: 'shipping', monthly_rolls_band: '6_20',
  runout_at: '2026-12-14', dispenser_sku: 'TK-062-FBA',
  dispenser: { label: '3" dispenser gun', size_in: 3, tape_included: true }, ...over,
});

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('https://fn.test/tk-drip', { method: 'POST', headers: { 'x-tk-drip-secret': 's3cret', ...headers }, body: JSON.stringify(body) });

test('safeEqual', () => {
  assert.ok(safeEqual('abc', 'abc'));
  assert.ok(!safeEqual('abc', 'abd'));
  assert.ok(!safeEqual('abc', 'abcd'));
  assert.ok(!safeEqual('', 'x'));
});

test('model: 3" gun gets 3" refills, attribution link preferred over brand_site, plain dp last', () => {
  const links = {
    [`drip|${ASIN.wide6}`]: 'https://amzn.to/drip-wide6',
    [ASIN.wide24]: 'https://amzn.to/site-wide24',
  };
  const m = buildModel(send(), links);
  assert.equal(m.refill_url, 'https://amzn.to/drip-wide6');
  assert.equal(m.refill_case_url, 'https://amzn.to/site-wide24');
  assert.equal(m.ultra_url, `https://www.amazon.com/dp/${ASIN.ultra6}`);
  assert.equal(m.refill_width, '3"');
  assert.equal(m.is_biz, true);
  assert.equal(m.runout_label, 'December 14');
  assert.match(String(m.lineup_url), /utm_content=tk-drip-a3_case_math/);
  const two = buildModel(send({ dispenser: { size_in: 2 }, segment: 'light', first_name: ' ' }), {});
  assert.equal(two.refill_url, `https://www.amazon.com/dp/${ASIN.std12}`);
  assert.equal(two.greeting_name, 'there');
  assert.equal(two.is_light, true);
  // No price or code ever goes into the model.
  assert.ok(!Object.values(m).some((v) => typeof v === 'string' && /\$\d/.test(v)));
});

test('drip: wrong or missing secret is 401, missing token is 503', async () => {
  const calls = fakeFetch(() => Response.json({}));
  assert.equal((await drip(post({}, { 'x-tk-drip-secret': 'nope' }), denv)).status, 401);
  assert.equal((await drip(new Request('https://fn.test', { method: 'POST' }), denv)).status, 401);
  assert.equal((await drip(post({}), { ...denv, dripSecret: '' })).status, 401);
  assert.equal((await drip(post({}), { ...denv, postmarkToken: '' })).status, 503);
  assert.equal(calls.length, 0);
});

test('drip: disabled state sends nothing', async () => {
  const calls = fakeFetch(() => Response.json({ state: 'disabled' }));
  const res = await drip(post({}), denv);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, state: 'disabled', sent: 0 });
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /rpc\/tk_drip_due$/);
});

test('drip: sends through Postmark broadcast with template, tag and metadata, then marks', async () => {
  const calls = fakeFetch((url) => {
    if (url.endsWith('/rpc/tk_drip_due')) {
      return Response.json({ state: 'ok', test_mode: true, sender: { from: 'Kennon at Tape King <hello@tapeking.com>', reply_to: 'help@tapeking.com' }, sends: [send(), send({ send_id: 8, email: 'bad@example.com' })], links: {} });
    }
    if (url.startsWith('https://pm.test')) {
      return url && calls.at(-1)!.body.To === 'bad@example.com'
        ? Response.json({ ErrorCode: 406, Message: 'Inactive recipient' }, { status: 422 })
        : Response.json({ ErrorCode: 0, MessageID: 'pm-1' });
    }
    return Response.json({ ok: true });
  });
  const res = await drip(post({}), denv);
  const out = await res.json();
  assert.equal(res.status, 200);
  assert.equal(out.sent, 1);
  assert.equal(out.failed, 1);
  const pm = calls.filter((c) => c.url === 'https://pm.test/email/withTemplate');
  assert.equal(pm.length, 2);
  assert.equal(pm[0].headers['x-postmark-server-token'], 'pm-token');
  assert.equal(pm[0].body.MessageStream, 'broadcast');
  assert.equal(pm[0].body.TemplateAlias, 'tk-a3-case-math');
  assert.equal(pm[0].body.Tag, 'tk-drip-a3_case_math');
  assert.deepEqual(pm[0].body.Metadata, { claim_id: 'c-1', send_id: '7', step_key: 'A3_case_math' });
  assert.equal(pm[0].body.ReplyTo, 'help@tapeking.com');
  const mark = calls.find((c) => c.url.endsWith('/rpc/tk_drip_mark'))!;
  assert.deepEqual(mark.body.p.results[0], { send_id: 7, ok: true, message_id: 'pm-1' });
  assert.equal(mark.body.p.results[1].ok, false);
  assert.match(mark.body.p.results[1].error, /406/);
});

test('drip: dry run previews without calling Postmark or mark', async () => {
  const calls = fakeFetch(() => Response.json({ state: 'ok', sender: { from: 'x@tapeking.com' }, sends: [send()], links: {} }));
  const out = await (await drip(post({ dry_run: true }), denv)).json();
  assert.equal(out.state, 'dry_run');
  assert.equal(out.would_send.length, 1);
  assert.equal(out.preview.To, 'pat@example.com');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.p.dry_run, true);
});

test('drip: RPC failure on mark is a 500', async () => {
  fakeFetch((url) => {
    if (url.endsWith('/rpc/tk_drip_due')) return Response.json({ state: 'ok', sender: { from: 'x@tapeking.com' }, sends: [send()], links: {} });
    if (url.startsWith('https://pm.test')) return Response.json({ ErrorCode: 0, MessageID: 'pm-1' });
    return new Response('boom', { status: 500 });
  });
  assert.equal((await drip(post({}), denv)).status, 500);
});

const hookReq = (body: unknown, auth = 'Basic ' + btoa('pm:hookpass')) =>
  new Request('https://fn.test/tk-postmark-webhook', { method: 'POST', headers: { authorization: auth }, body: typeof body === 'string' ? body : JSON.stringify(body) });

test('webhook: bad auth 401, bad body 400, unconfigured 503', async () => {
  const calls = fakeFetch(() => Response.json({ result: 'ok' }));
  assert.equal((await hook(hookReq({ RecordType: 'Click' }, 'Basic ' + btoa('pm:wrong')), wenv)).status, 401);
  assert.equal((await hook(hookReq('not json'), wenv)).status, 400);
  assert.equal((await hook(hookReq([1, 2]), wenv)).status, 400);
  assert.equal((await hook(hookReq({}), { ...wenv, pass: '' })).status, 503);
  assert.equal(calls.length, 0);
});

test('webhook: forwards the payload to tk_postmark_event; RPC failure is 500 so Postmark retries', async () => {
  const calls = fakeFetch(() => Response.json({ result: 'ok', effect: 'suppressed' }));
  const ev = { RecordType: 'Bounce', Type: 'HardBounce', MessageID: 'pm-1', Email: 'pat@example.com' };
  const res = await hook(hookReq(ev), wenv);
  assert.equal(res.status, 200);
  assert.match(calls[0].url, /rpc\/tk_postmark_event$/);
  assert.deepEqual(calls[0].body.p, ev);
  fakeFetch(() => new Response('down', { status: 503 }));
  assert.equal((await hook(hookReq(ev), wenv)).status, 500);
});
