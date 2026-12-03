// Deno entrypoint; the logic lives in handler.ts (runs under Node for tests).
// Deploy: supabase functions deploy tk-postmark-webhook --no-verify-jwt.
// Secrets: POSTMARK_WEBHOOK_USER, POSTMARK_WEBHOOK_PASS (the Basic auth set on the
// Postmark webhook URL).
import { readEnv } from '../_shared/http.ts';
import { handle } from './handler.ts';

const get = (k: string) => Deno.env.get(k);
const env = { ...readEnv(get), user: get('POSTMARK_WEBHOOK_USER') ?? '', pass: get('POSTMARK_WEBHOOK_PASS') ?? '' };

Deno.serve((req) => handle(req, env));
