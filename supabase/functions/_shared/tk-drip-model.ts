// What each Tape King drip email links to, and the TemplateModel tk-drip hands Postmark.
// Copy lives in email/tape-king/claim-drip/*.md (synced to Postmark as templates); this
// file only decides WHICH listing each button opens, so changing a CTA is a code review,
// not a template edit. ASINs are from src/content/brands/tape-king/catalog.yaml.
//
// Links: the drip's Amazon Attribution tag for that ASIN (channel tk_drip, one per ASIN)
// when one exists, else the site's brand_site tag, else the plain listing. Which email
// drove the click shows in Postmark (Tag = step) and utm_content on site links. Never a tapeking.com price or code: every buy button goes to Amazon.

export type DripSend = {
  send_id: number;
  claim_id: string;
  step_key: string;
  occurrence: number;
  flow: 'A' | 'B' | 'D';
  template_alias: string;
  attribution_tag: string;
  email: string;
  first_name: string;
  segment: 'biz_high' | 'biz_core' | 'light';
  use_case: string;
  monthly_rolls_band: string;
  runout_at: string | null;
  dispenser_sku: string | null;
  dispenser: { label?: string; size_in?: number; tape_included?: boolean } | null;
};

export type Links = Record<string, string>; // 'drip|<asin>' or '<asin>' → Attribution URL

export const SITE = 'https://www.tapeking.com';

// Listings by role. Refills follow the dispenser the claimant got (3" gun → 3" tape).
export const ASIN = {
  std6: 'B01K0Z9QYK', // Standard Clear 2" × 60 yd, 6
  std12: 'B01KGTT7GC', // 12
  std36: 'B01K86O8MQ', // 36-roll case
  xl36: 'B06XPQL8D5', // XL 110 yd, 36
  wide6: 'B071P27YFX', // Standard Clear 3" wide, 6
  wide24: 'B074TYN7MD', // 3" wide, 24
  ultra6: 'B072LGT8CX', // Ultra Thick 3.2 mil, 6
  ultra36: 'B01LR0L4T2', // Ultra Thick, 36
  gaffers: 'B01N48VBS7', // Gaffers, black
  knives: 'B0751PNK7W', // Utility knife 12-pack
  gun2in2pk: 'B01MAT3DPM', // 2" dispenser gun, 2-pack
} as const;

const BAND_LABEL: Record<string, string> = {
  le1: 'about a roll a month or less',
  '2_5': '2 to 5 rolls a month',
  '6_20': '6 to 20 rolls a month',
  '21_50': '21 to 50 rolls a month',
  '50_plus': 'more than 50 rolls a month',
};

export function amazonUrl(links: Links, asin: string): string {
  return links[`drip|${asin}`] ?? links[asin] ?? `https://www.amazon.com/dp/${asin}`;
}

export function siteUrl(path: string, tag: string): string {
  const u = new URL(path, SITE);
  u.searchParams.set('utm_source', 'email');
  u.searchParams.set('utm_medium', 'drip');
  u.searchParams.set('utm_campaign', 'tk_dispenser_drip');
  u.searchParams.set('utm_content', tag);
  return u.toString();
}

function runoutLabel(d: string | null): string {
  if (!d) return '';
  const dt = new Date(`${d}T12:00:00Z`);
  return dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' });
}

/** Flat TemplateModel (Postmark's Mustachio: {{key}}, {{#flag}}…{{/flag}}). */
export function buildModel(send: DripSend, links: Links): Record<string, string | boolean> {
  const tag = send.attribution_tag;
  const wide = Number(send.dispenser?.size_in) === 3;
  const amz = (asin: string) => amazonUrl(links, asin);
  const name = (send.first_name ?? '').trim();
  return {
    first_name: name,
    greeting_name: name || 'there',
    is_biz: send.segment !== 'light',
    is_biz_high: send.segment === 'biz_high',
    is_light: send.segment === 'light',
    dispenser_label: send.dispenser?.label ?? 'dispenser gun',
    dispenser_is_3in: wide,
    dispenser_is_2in: !wide,
    tape_included: Boolean(send.dispenser?.tape_included),
    volume_label: BAND_LABEL[send.monthly_rolls_band] ?? '',
    runout_label: runoutLabel(send.runout_at),
    refill_width: wide ? '3"' : '2"',
    // Same-width refills for the gun they got.
    refill_url: amz(wide ? ASIN.wide6 : ASIN.std12),
    refill_case_url: amz(wide ? ASIN.wide24 : ASIN.std36),
    refill_case_label: wide ? '24-roll 3" case' : '36-roll case',
    standard_url: amz(ASIN.std12),
    standard_case_url: amz(ASIN.std36),
    xl_case_url: amz(ASIN.xl36),
    ultra_url: amz(ASIN.ultra6),
    ultra_case_url: amz(ASIN.ultra36),
    gaffers_url: amz(ASIN.gaffers),
    knives_url: amz(ASIN.knives),
    moving_tape_url: amz(ASIN.std6),
    gun_2in_url: amz(ASIN.gun2in2pk),
    finish_claim_url: siteUrl('/claim/', tag),
    lineup_url: siteUrl('/products/', tag),
  };
}

/** Postmark /email/withTemplate body for one send. */
export function postmarkMessage(
  send: DripSend,
  links: Links,
  sender: { from?: string | null; reply_to?: string | null },
  stream: string
) {
  return {
    From: sender.from,
    ...(sender.reply_to ? { ReplyTo: sender.reply_to } : {}),
    To: send.email,
    TemplateAlias: send.template_alias,
    TemplateModel: buildModel(send, links),
    MessageStream: stream,
    Tag: send.attribution_tag,
    Metadata: { claim_id: send.claim_id, send_id: String(send.send_id), step_key: send.step_key },
    TrackOpens: true,
    TrackLinks: 'HtmlAndText',
  };
}
