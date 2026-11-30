// Builds the Tape King claim-drip Postmark templates from email/tape-king/claim-drip/*.md
// and, with --push, creates or updates them on the Postmark server (Templates API, by
// alias; the layout goes up first as alias tk-drip-layout). Nothing is ever sent.
//
//   node scripts/tk-email-templates.mjs            # build + check only
//   node scripts/tk-email-templates.mjs --preview  # also write .preview/*.html with sample data
//   POSTMARK_SERVER_TOKEN=... node scripts/tk-email-templates.mjs --push
//
// Checks fail the run if a template uses a model field tk-drip doesn't send, has no
// button, or contains a price, a review ask, a promo code or "since 2016".
import fs from 'node:fs';
import path from 'node:path';

const DIR = path.resolve('email/tape-king/claim-drip');
const LAYOUT_ALIAS = 'tk-drip-layout';
const push = process.argv.includes('--push');
const preview = process.argv.includes('--preview');

// Keep in step with buildModel() in supabase/functions/_shared/tk-drip-model.ts.
const MODEL_KEYS = new Set([
  'first_name', 'greeting_name', 'is_biz', 'is_biz_high', 'is_light', 'dispenser_label',
  'dispenser_is_3in', 'dispenser_is_2in', 'tape_included', 'volume_label', 'runout_label',
  'refill_width', 'refill_url', 'refill_case_url', 'refill_case_label', 'standard_url',
  'standard_case_url', 'xl_case_url', 'ultra_url', 'ultra_case_url', 'gaffers_url',
  'knives_url', 'moving_tape_url', 'gun_2in_url', 'finish_claim_url', 'lineup_url',
]);
const BANNED = [
  [/\$\s?\d/, 'a price'],
  [/\breview/i, 'a review mention'],
  [/since 2016/i, '"since 2016"'],
  [/\b(promo|coupon|discount)\s*code/i, 'a code'],
  [/% off/i, 'a discount'],
];

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const inline = (s) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" style="color:#1d1d1b;">$1</a>');
const inlineText = (s) => s.replace(/\*\*(.+?)\*\*/g, '$1').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
const BUTTON = /^\[\[(.+?)\]\]\((.+?)\)$/;

function parse(file) {
  const raw = fs.readFileSync(path.join(DIR, file), 'utf8');
  const m = raw.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) throw new Error(`${file}: missing frontmatter`);
  const meta = Object.fromEntries(m[1].split('\n').map((l) => l.split(/:\s(.*)/s).slice(0, 2).map((x) => x.trim())));
  const blocks = m[2].trim().split(/\n\s*\n/);
  const html = [];
  const text = [];
  for (const b of blocks) {
    const lines = b.split('\n');
    const btn = b.trim().match(BUTTON);
    if (btn) {
      html.push(`<p style="margin:24px 0;"><a href="${btn[2]}" style="display:inline-block;background:#f2b705;color:#1d1d1b;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:4px;">${esc(btn[1])}</a></p>`);
      text.push(`${btn[1]}: ${btn[2]}`);
    } else if (lines.every((l) => l.startsWith('- '))) {
      html.push(`<ul style="padding-left:20px;margin:0 0 16px;">${lines.map((l) => `<li style="margin:0 0 8px;">${inline(l.slice(2))}</li>`).join('')}</ul>`);
      text.push(lines.map((l) => `- ${inlineText(l.slice(2))}`).join('\n'));
    } else {
      html.push(`<p style="margin:0 0 16px;">${lines.map(inline).join('<br>')}</p>`);
      text.push(lines.map(inlineText).join('\n'));
    }
  }
  const pre = meta.preheader ? `<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(meta.preheader)}</span>\n` : '';
  return {
    alias: file.replace(/\.md$/, ''),
    subject: meta.subject,
    html: pre + html.join('\n'),
    text: text.join('\n\n') + '\n\n--\nFogo Brands LLC, 1590 East Joyce Boulevard, Unit 10471, Fayetteville, AR 72703\nUnsubscribe: {{{ pm:unsubscribe }}}\n',
    body: m[2],
  };
}

function check(t) {
  const errs = [];
  if (!t.subject) errs.push('no subject');
  for (const [, key] of (t.subject + t.body).matchAll(/\{\{[#^/]?\s*([a-z_0-9]+)\s*\}\}/g)) {
    if (!MODEL_KEYS.has(key)) errs.push(`unknown field {{${key}}}`);
  }
  if (!/\[\[.+?\]\]\(.+?\)/.test(t.body)) errs.push('no button');
  for (const [re, what] of BANNED) if (re.test(t.subject + '\n' + t.body)) errs.push(`contains ${what}`);
  return errs;
}

// Mustachio-lite render for previews only (sections, inverted sections, values).
function render(s, model) {
  s = s.replace(/\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, k, inner) => (model[k] ? inner : ''));
  s = s.replace(/\{\{\^(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_, k, inner) => (model[k] ? '' : inner));
  return s.replace(/\{\{\{?\s*([@\w:]+)\s*\}?\}\}/g, (_, k) => (k in model ? String(model[k]) : `{{${k}}}`));
}

const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.md') && f !== 'README.md').sort();
const templates = files.map(parse);
let bad = 0;
for (const t of templates) {
  const errs = check(t);
  if (errs.length) { bad++; console.error(`✗ ${t.alias}: ${errs.join('; ')}`); } else console.log(`✓ ${t.alias}  "${t.subject}"`);
}
if (bad) process.exit(1);
const layout = fs.readFileSync(path.join(DIR, '_layout.html'), 'utf8');

if (preview) {
  const { buildModel } = await import('../supabase/functions/_shared/tk-drip-model.ts');
  const out = path.join(DIR, '.preview');
  fs.mkdirSync(out, { recursive: true });
  const sample = {
    send_id: 1, claim_id: 'sample', step_key: 'sample', occurrence: 1, flow: 'A', template_alias: '',
    attribution_tag: 'tk-drip-sample', email: 'sample@example.com', first_name: 'Pat', segment: 'biz_high',
    use_case: 'shipping_ecommerce', monthly_rolls_band: '21_50', runout_at: '2026-12-14', dispenser_sku: 'TK-062-FBA',
    dispenser: { label: '3" dispenser gun', size_in: 3, tape_included: true },
  };
  const model = { ...buildModel(sample, {}), 'pm:unsubscribe': '#unsubscribe' };
  for (const t of templates) {
    const html = render(layout.replace('{{{ @content }}}', t.html), model);
    fs.writeFileSync(path.join(out, `${t.alias}.html`), `<!-- Subject: ${render(t.subject, model)} -->\n${html}`);
    fs.writeFileSync(path.join(out, `${t.alias}.txt`), `Subject: ${render(t.subject, model)}\n\n${render(t.text, model)}`);
  }
  console.log(`previews → ${path.relative(process.cwd(), out)}/`);
}

if (push) {
  const token = process.env.POSTMARK_SERVER_TOKEN;
  if (!token) { console.error('POSTMARK_SERVER_TOKEN is required for --push.'); process.exit(1); }
  const api = async (method, p, body) => {
    const res = await fetch(`https://api.postmarkapp.com${p}`, {
      method,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Postmark-Server-Token': token },
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };
  const upsert = async (alias, payload) => {
    const got = await api('GET', `/templates/${encodeURIComponent(alias)}`);
    const r = got.status === 200
      ? await api('PUT', `/templates/${encodeURIComponent(alias)}`, payload)
      : await api('POST', '/templates', { ...payload, Alias: alias });
    if (r.status >= 300 || r.json.ErrorCode) throw new Error(`${alias}: ${r.status} ${r.json.Message ?? ''}`);
    console.log(`  ${got.status === 200 ? 'updated' : 'created'} ${alias}`);
  };
  await upsert(LAYOUT_ALIAS, { Name: 'Tape King drip layout', TemplateType: 'Layout', HtmlBody: layout, TextBody: '{{{ @content }}}' });
  for (const t of templates) {
    await upsert(t.alias, { Name: `Tape King drip: ${t.alias}`, TemplateType: 'Standard', LayoutTemplate: LAYOUT_ALIAS, Subject: t.subject, HtmlBody: t.html, TextBody: t.text });
  }
}
