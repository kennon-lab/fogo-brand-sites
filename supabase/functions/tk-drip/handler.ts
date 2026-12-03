// tk-drip — sends the Tape King dispenser drip (TAPEKING_DISPENSER_FUNNEL_SCOPE.md,
// Phase 3). pg_cron posts here every 15 minutes (sql/tk_drip_cron.sql) with the
// x-tk-drip-secret header. One run: public.tk_drip_due picks and locks up to one due
// send per claim (it holds every rail: drip_enabled, sender, weekday 8–17 CT window,
// suppression, test-recipient mode), we send each through Postmark's broadcast stream
// with its template, then public.tk_drip_mark records sent/failed and re-arms Flow D.
//
// Body (all optional): { dry_run: true } returns what would go without locking or
// sending; { ignore_window: true } is honoured only in test-recipient mode (in the RPC).
import { type Env, json, readJson, rpc } from '../_shared/http.ts';
import { type DripSend, type Links, postmarkMessage } from '../_shared/tk-drip-model.ts';

export type DripEnv = Env & {
  postmarkToken: string; // POSTMARK_SERVER_TOKEN (tapeking server)
  dripSecret: string; // TK_DRIP_SECRET, same value as Vault tk_drip_secret
  stream: string; // POSTMARK_BROADCAST_STREAM, default 'broadcast'
  postmarkApi?: string; // tests only
};

type Due = {
  state: 'ok' | 'disabled' | 'no_sender' | 'outside_window';
  test_mode?: boolean;
  sender?: { from?: string | null; reply_to?: string | null };
  sends?: DripSend[];
  links?: Links;
};

const enc = new TextEncoder();

/** Constant-time compare so the secret can't be guessed a byte at a time. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

export async function handle(req: Request, env: DripEnv): Promise<Response> {
  if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  // Fail closed: no secret configured means nobody gets in.
  if (!env.dripSecret || !safeEqual(req.headers.get('x-tk-drip-secret') ?? '', env.dripSecret)) {
    return json({ ok: false, error: 'auth' }, 401);
  }
  if (!env.supabaseUrl || !env.serviceKey || !env.postmarkToken) {
    return json({ ok: false, error: 'unavailable' }, 503);
  }

  const body = (await readJson(req, 2_000)) ?? {};
  const dryRun = body.dry_run === true;

  let due: Due;
  try {
    due = await rpc<Due>(env, 'tk_drip_due', { dry_run: dryRun, ignore_window: body.ignore_window === true });
  } catch (err) {
    console.error('[tk-drip] due', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'server' }, 500);
  }
  if (due.state !== 'ok') return json({ ok: true, state: due.state, sent: 0 }, 200);

  const sends = due.sends ?? [];
  const links = due.links ?? {};
  const sender = due.sender ?? {};
  if (dryRun) {
    return json({
      ok: true,
      state: 'dry_run',
      test_mode: Boolean(due.test_mode),
      would_send: sends.map((s) => ({ send_id: s.send_id, step_key: s.step_key, template: s.template_alias })),
      preview: sends[0] ? postmarkMessage(sends[0], links, sender, env.stream) : null,
    }, 200);
  }

  const results: { send_id: number; ok: boolean; message_id?: string; error?: string }[] = [];
  for (const s of sends) {
    try {
      const res = await fetch(`${env.postmarkApi ?? 'https://api.postmarkapp.com'}/email/withTemplate`, {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Postmark-Server-Token': env.postmarkToken,
        },
        body: JSON.stringify(postmarkMessage(s, links, sender, env.stream)),
      });
      const out = (await res.json().catch(() => ({}))) as { ErrorCode?: number; Message?: string; MessageID?: string };
      if (res.ok && !out.ErrorCode && out.MessageID) {
        results.push({ send_id: s.send_id, ok: true, message_id: out.MessageID });
      } else {
        results.push({ send_id: s.send_id, ok: false, error: `${res.status} ${out.ErrorCode ?? ''} ${out.Message ?? ''}`.trim().slice(0, 300) });
      }
    } catch (err) {
      results.push({ send_id: s.send_id, ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) });
    }
  }

  // Rows stay 'sending' if this fails; tk_drip_due marks them failed after 15 min and
  // never resends, so a crash here can't double-mail anyone.
  try {
    if (results.length) await rpc(env, 'tk_drip_mark', { results });
  } catch (err) {
    console.error('[tk-drip] mark', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'mark', sent: results.filter((r) => r.ok).length }, 500);
  }
  const sent = results.filter((r) => r.ok).length;
  if (sent < results.length) console.warn('[tk-drip] failed', results.filter((r) => !r.ok));
  return json({ ok: true, state: 'ok', test_mode: Boolean(due.test_mode), sent, failed: results.length - sent }, 200);
}
