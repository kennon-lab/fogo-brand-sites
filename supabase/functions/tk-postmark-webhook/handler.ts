// tk-postmark-webhook — Postmark posts delivery, bounce, spam-complaint, click and
// subscription-change events here (one webhook on the tapeking server's broadcast
// stream, Basic auth set in Postmark's webhook settings). Each payload goes to
// public.tk_postmark_event, which stores it once and applies its effect: unsubscribe,
// hard bounce or complaint cancels the claim's remaining sends; a click on a Flow D
// email ends the replenishment loop. Returns 500 when the RPC fails so Postmark retries.
import { type Env, json, rpc } from '../_shared/http.ts';
import { safeEqual } from '../tk-drip/handler.ts';

export type WebhookEnv = Env & { user: string; pass: string };

export async function handle(req: Request, env: WebhookEnv): Promise<Response> {
  if (req.method !== 'POST') return json({ ok: false, error: 'method' }, 405);
  if (!env.user || !env.pass) return json({ ok: false, error: 'unavailable' }, 503);
  const expected = 'Basic ' + btoa(`${env.user}:${env.pass}`);
  if (!safeEqual(req.headers.get('authorization') ?? '', expected)) {
    return json({ ok: false, error: 'auth' }, 401, { 'WWW-Authenticate': 'Basic realm="tk-postmark"' });
  }
  if (!env.supabaseUrl || !env.serviceKey) return json({ ok: false, error: 'unavailable' }, 503);

  const text = await req.text();
  if (!text || text.length > 64_000) return json({ ok: false, error: 'body' }, 400);
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return json({ ok: false, error: 'body' }, 400);
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return json({ ok: false, error: 'body' }, 400);

  try {
    const out = await rpc<{ result?: string }>(env, 'tk_postmark_event', payload);
    return json({ ok: true, result: out?.result ?? null }, 200);
  } catch (err) {
    console.error('[tk-postmark-webhook]', err instanceof Error ? err.message : err);
    return json({ ok: false, error: 'server' }, 500);
  }
}
