// Deno entrypoint; the logic lives in handler.ts (runs under Node for tests).
// Deploy: supabase functions deploy tk-drip --no-verify-jwt (see supabase/config.toml).
// Secrets: POSTMARK_SERVER_TOKEN, TK_DRIP_SECRET (+ optional POSTMARK_BROADCAST_STREAM).
// Called only by pg_cron (sql/tk_drip_cron.sql); nothing sends until program_config
// drip_enabled is true or drip_test_recipients lists test addresses.
import { readEnv } from '../_shared/http.ts';
import { handle } from './handler.ts';

const get = (k: string) => Deno.env.get(k);
const env = {
  ...readEnv(get),
  postmarkToken: get('POSTMARK_SERVER_TOKEN') ?? '',
  dripSecret: get('TK_DRIP_SECRET') ?? '',
  stream: get('POSTMARK_BROADCAST_STREAM') || 'broadcast',
};

Deno.serve((req) => handle(req, env));
