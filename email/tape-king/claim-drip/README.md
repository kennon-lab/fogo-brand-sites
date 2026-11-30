# Tape King claim drip: Postmark templates

One file per step in `marketing.tk_email_steps` (sql/tk_dispenser_funnel_phase1.sql). The
file name is the step's `postmark_template_alias`. `scripts/tk-email-templates.mjs` turns
each into an HTML + text body inside `_layout.html` and, with `--push`, creates or updates
the template on the Postmark server (Templates API, by alias). Nothing here sends mail.

Format: YAML-ish frontmatter (`subject`, `preheader`, `from_note`), then a small markdown
subset: paragraphs, `**bold**`, `[text](url)`, `- ` lists, and `[[Button text]](url)` for
the one button. Values in `{{double braces}}` come from the TemplateModel that
`supabase/functions/_shared/tk-drip-model.ts` builds (Postmark Mustachio: `{{#flag}}…{{/flag}}`
shows a block when the flag is true, `{{^flag}}…{{/flag}}` when it's false).

Copy rules (scope doc + drip-v1.md guardrails):
- Every buy button goes to Amazon (an Attribution tag when one exists). No tapeking.com
  prices, codes or checkout; no hard-coded prices anywhere.
- No review asks, no incentive tied to a review, no "since 2016", no competitor mil
  figures. Specs used: 2.7 mil Standard Clear, 3.2 mil Ultra Thick, 60-yd rolls, 110-yd XL,
  3" wide.
- Named sender; A5 is from Kennon. Physical address and `{{{ pm:unsubscribe }}}` are in
  the layout (broadcast stream).
- B1 is the abandoned-claim nudge: it only goes to people who started a claim and gave
  marketing consent, and it stops the moment the claim completes.

To review: `node scripts/tk-email-templates.mjs --preview` writes HTML previews with sample
data to `email/tape-king/claim-drip/.preview/` (git-ignored).
