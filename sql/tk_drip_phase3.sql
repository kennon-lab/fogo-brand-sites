-- Tape King dispenser funnel — Phase 3 (drip). NOT APPLIED. Apply after
-- tk_dispenser_funnel_phase1.sql and tk_claim_address_dup_cancels_flow_b.sql, as migration
-- `tk_drip_phase3`. Nothing here sends mail by itself: tk-drip (Edge Function) asks
-- public.tk_drip_due for work, sends through Postmark and reports back through
-- public.tk_drip_mark; tk-postmark-webhook hands every Postmark event to
-- public.tk_postmark_event. The 15-minute schedule is a separate file
-- (sql/tk_drip_cron.sql), applied only once both functions are deployed.
--
-- Safety rails (all enforced here, so a bug in the function can't skip them):
-- * Off unless marketing.program_config `drip_enabled` is true, OR `drip_test_recipients`
--   lists addresses — then ONLY those addresses get mail, whatever drip_enabled says.
-- * No From address (`drip_sender.from`) = no sends.
-- * Send window (`send_window`, weekdays 08:00–17:00 CT); test mode may ignore it.
-- * Never burst old rows: anything more than `drip_max_overdue` (4 days) past due is
--   marked skipped, not sent. Covers the launch (Phase 1 rows dated Oct 26+) and outages.
-- * At most one drip email per claimant per run and per 20 hours.
-- * A row stuck in `sending` for 15 minutes is marked failed, never retried — Postmark
--   may have accepted it, and a duplicate is worse than a miss.
-- * Unsubscribed, rejected and cancelled claims never get mail; pending_review claims
--   wait (A1 says the claim is confirmed).
--
-- Same conventions as Phase 1: SECURITY INVOKER, search_path = '', EXECUTE for
-- service_role only, marketing schema stays out of PostgREST's db_schemas.

begin;

-- ---------------------------------------------------------------- schema

alter table marketing.tk_email_sends drop constraint tk_email_sends_status_check;
alter table marketing.tk_email_sends add constraint tk_email_sends_status_check
  check (status in ('scheduled', 'sending', 'sent', 'skipped', 'failed', 'cancelled'));
alter table marketing.tk_email_sends add column locked_at timestamptz;
create index tk_email_sends_sending on marketing.tk_email_sends (locked_at) where status = 'sending';
create index tk_email_sends_claim_sent on marketing.tk_email_sends (claim_id, sent_at) where sent_at is not null;

-- Postmark retries webhooks; the same payload twice is stored once.
alter table marketing.tk_email_events add column claim_id uuid references marketing.tk_claims (id);
alter table marketing.tk_email_events add column payload_md5 text;
create unique index tk_email_events_payload_uq on marketing.tk_email_events (payload_md5);

insert into marketing.program_config (key, value, note) values
  ('drip_sender', '{"from": "Tape King <support@tapeking.com>", "reply_to": "support@tapeking.com"}',
   'From / Reply-To for the drip (Postmark sender signature on the verified tapeking.com domain). from null = tk-drip sends nothing.'),
  ('drip_test_recipients', '[]',
   'Non-empty = test mode: ONLY these addresses get drip mail, whatever drip_enabled says. Use for the Phase 3 acceptance test.'),
  ('drip_max_overdue', '"4 days"',
   'Sends further past due than this are skipped, never sent (launch backlog, outages). 4 days covers a weekend plus a holiday.'),
  ('drip_batch', '100', 'Max sends tk-drip takes per run (every 15 min).')
on conflict (key) do nothing;

-- ---------------------------------------------------------------- tk-drip: pick work

-- p: dry_run (bool: pick nothing, change nothing, just report), limit (int),
-- ignore_window (bool, honoured in test mode only).
-- Returns { state, test_mode, sender, sends: [...], links: { 'drip|<asin>' | '<asin>': url } }.
-- state: ok | disabled | no_sender | outside_window.
create function public.tk_drip_due(p jsonb default '{}'::jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_win jsonb := coalesce(marketing.cfg('send_window'), '{}'::jsonb);
  v_tz text := coalesce(v_win ->> 'tz', 'America/Chicago');
  v_local timestamp := now() at time zone v_tz;
  v_test text[] := coalesce(array(select lower(btrim(e))
                                  from jsonb_array_elements_text(coalesce(marketing.cfg('drip_test_recipients'), '[]'::jsonb)) e), '{}');
  v_test_mode boolean;
  v_enabled boolean := coalesce((marketing.cfg('drip_enabled'))::boolean, false);
  v_sender jsonb := coalesce(marketing.cfg('drip_sender'), '{}'::jsonb);
  v_dry boolean := coalesce((p ->> 'dry_run')::boolean, false);
  v_limit int := least(greatest(coalesce((p ->> 'limit')::int, (marketing.cfg('drip_batch'))::int, 100), 1), 500);
  v_max_overdue interval := coalesce((marketing.cfg('drip_max_overdue') #>> '{}')::interval, interval '4 days');
  v_ids bigint[];
  v_sends jsonb;
  v_links jsonb;
begin
  v_test_mode := cardinality(v_test) > 0;
  if not v_enabled and not v_test_mode then
    return jsonb_build_object('state', 'disabled');
  end if;
  if nullif(btrim(v_sender ->> 'from'), '') is null then
    return jsonb_build_object('state', 'no_sender');
  end if;
  if not (v_test_mode and coalesce((p ->> 'ignore_window')::boolean, false)) and not (
    extract(isodow from v_local)::int in (select jsonb_array_elements_text(coalesce(v_win -> 'weekdays', '[1,2,3,4,5]'))::int)
    and v_local::time >= coalesce(v_win ->> 'start', '08:00')::time
    and v_local::time < coalesce(v_win ->> 'end', '17:00')::time
  ) then
    return jsonb_build_object('state', 'outside_window', 'test_mode', v_test_mode);
  end if;

  if not v_dry then
    -- Stuck mid-send for 15 min: Postmark may have it. Fail it, never resend.
    update marketing.tk_email_sends s set status = 'failed', error = 'stuck_sending', locked_at = null
    where s.status = 'sending' and s.locked_at < now() - interval '15 minutes';

    -- Suppressed or dead claims: cancel what is left.
    update marketing.tk_email_sends s set status = 'cancelled', error = 'claim_suppressed'
    from marketing.tk_claims c
    where c.id = s.claim_id and s.status = 'scheduled'
      and (c.unsubscribed_at is not null or c.status in ('rejected', 'cancelled'));

    -- Flow B only for claims that are still unfinished.
    update marketing.tk_email_sends s set status = 'cancelled', error = 'claim_completed'
    from marketing.tk_claims c, marketing.tk_email_steps st
    where c.id = s.claim_id and st.step_key = s.step_key and st.flow = 'B'
      and s.status = 'scheduled' and c.completed_at is not null;

    -- Too old to send (pending_review claims excepted: they have not been released yet).
    update marketing.tk_email_sends s set status = 'skipped', error = 'overdue'
    from marketing.tk_claims c
    where c.id = s.claim_id and s.status = 'scheduled' and c.status <> 'pending_review'
      and s.scheduled_for < now() - v_max_overdue
      and (not v_test_mode or c.email = any (v_test));
  end if;

  -- One due send per claim (earliest first), none for a claim mailed in the last 20 h.
  with due as (
    select distinct on (s.claim_id) s.id, s.scheduled_for
    from marketing.tk_email_sends s
    join marketing.tk_claims c on c.id = s.claim_id
    join marketing.tk_email_steps st on st.step_key = s.step_key and st.active
    where s.status = 'scheduled' and s.scheduled_for <= now()
      and s.scheduled_for >= now() - v_max_overdue
      and c.unsubscribed_at is null
      and c.status not in ('rejected', 'cancelled', 'pending_review')
      and (st.flow <> 'B' or c.completed_at is null)
      and (not v_test_mode or c.email = any (v_test))
      and not exists (
        select 1 from marketing.tk_email_sends x
        where x.claim_id = s.claim_id
          and (x.status = 'sending' or x.sent_at > now() - interval '20 hours')
      )
    order by s.claim_id, s.scheduled_for, s.id
  )
  select coalesce(array_agg(d.id order by d.scheduled_for, d.id), '{}') into v_ids
  from (select * from due order by scheduled_for, id limit v_limit) d;

  if not v_dry and cardinality(v_ids) > 0 then
    -- Lock: a second, overlapping run skips these rows.
    update marketing.tk_email_sends s set status = 'sending', locked_at = now()
    where s.id = any (v_ids) and s.status = 'scheduled';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'send_id', s.id, 'claim_id', s.claim_id, 'step_key', s.step_key, 'occurrence', s.occurrence,
           'flow', st.flow, 'template_alias', st.postmark_template_alias, 'attribution_tag', st.attribution_tag,
           'email', c.email, 'first_name', c.first_name, 'segment', c.segment, 'use_case', c.use_case,
           'monthly_rolls_band', c.monthly_rolls_band, 'runout_at', c.runout_at, 'status', c.status,
           'dispenser_sku', c.dispenser_sku,
           'dispenser', marketing.cfg('dispensers') -> coalesce(c.dispenser_sku, marketing.cfg('active_dispenser_sku') #>> '{}'),
           'scheduled_for', s.scheduled_for
         ) order by s.scheduled_for, s.id), '[]'::jsonb)
  into v_sends
  from marketing.tk_email_sends s
  join marketing.tk_claims c on c.id = s.claim_id
  join marketing.tk_email_steps st on st.step_key = s.step_key
  where s.id = any (v_ids);

  -- Amazon links per ASIN. bronze.attribution_links is unique on (brand, asin, channel),
  -- so a drip tag is one row per ASIN (channel tk_drip, from
  -- `npm run attribution-tags -- --brand=tape-king --channel=tk_drip`), keyed 'drip|<asin>';
  -- the site's tag is keyed '<asin>'. Per-email results come from the Postmark Tag and
  -- utm_content, not from Attribution.
  select coalesce(jsonb_object_agg(l.key, l.url), '{}'::jsonb) into v_links
  from (
    select distinct on (t.channel, t.asin)
           case when t.channel = 'tk_drip' then 'drip|' || t.asin else t.asin end as key,
           t.attribution_url as url
    from bronze.attribution_links t
    where t.brand = 'Tape King' and t.is_active and t.channel in ('tk_drip', 'brand_site')
      and t.attribution_url is not null
    order by t.channel, t.asin, t.created_at desc
  ) l;

  return jsonb_build_object('state', 'ok', 'test_mode', v_test_mode, 'dry_run', v_dry,
                            'sender', v_sender, 'sends', v_sends, 'links', v_links);
end $$;

-- ---------------------------------------------------------------- tk-drip: report back

-- p: { results: [{ send_id, ok, message_id, error }] }. Only rows still `sending` move.
-- A sent Flow D email re-arms the next occurrence: + greatest(run-out cycle, repeat_min),
-- unless the claimant is unsubscribed or has clicked a Flow D email (they reordered).
create function public.tk_drip_mark(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  r jsonb;
  v_sent int := 0;
  v_failed int := 0;
  v_rearmed int := 0;
  v_row marketing.tk_email_sends%rowtype;
begin
  for r in select * from jsonb_array_elements(coalesce(p -> 'results', '[]'::jsonb)) loop
    if coalesce((r ->> 'ok')::boolean, false) then
      update marketing.tk_email_sends s
      set status = 'sent', sent_at = now(), postmark_message_id = nullif(r ->> 'message_id', ''),
          error = null, locked_at = null
      where s.id = (r ->> 'send_id')::bigint and s.status = 'sending'
      returning * into v_row;
      if found then
        v_sent := v_sent + 1;
        insert into marketing.tk_email_sends (claim_id, step_key, occurrence, scheduled_for)
        select v_row.claim_id, v_row.step_key, v_row.occurrence + 1,
               now() + greatest(make_interval(days => marketing.tk_runout_days(c.monthly_rolls_band)), st.repeat_min)
        from marketing.tk_email_steps st
        join marketing.tk_claims c on c.id = v_row.claim_id
        where st.step_key = v_row.step_key and st.flow = 'D' and st.active and st.repeat_min is not null
          and c.unsubscribed_at is null
          and not exists (
            select 1 from marketing.tk_email_events e
            join marketing.tk_email_sends ds on ds.postmark_message_id = e.postmark_message_id
            join marketing.tk_email_steps dst on dst.step_key = ds.step_key and dst.flow = 'D'
            where e.record_type = 'Click' and ds.claim_id = v_row.claim_id
          )
        on conflict (claim_id, step_key, occurrence) do nothing;
        if found then v_rearmed := v_rearmed + 1; end if;
      end if;
    else
      update marketing.tk_email_sends s
      set status = 'failed', error = left(coalesce(r ->> 'error', 'unknown'), 300), locked_at = null
      where s.id = (r ->> 'send_id')::bigint and s.status = 'sending';
      if found then v_failed := v_failed + 1; end if;
    end if;
  end loop;
  return jsonb_build_object('sent', v_sent, 'failed', v_failed, 'rearmed', v_rearmed);
end $$;

-- ---------------------------------------------------------------- Postmark webhook

-- p: one Postmark webhook payload (Delivery, Open, Click, Bounce, SpamComplaint,
-- SubscriptionChange). Stores it once, ties it to the claim (by MessageID, then
-- Metadata.claim_id, then email), and:
-- * unsubscribe (SubscriptionChange with SuppressSending), hard bounce or spam complaint
--   → unsubscribed_at + cancel every scheduled send of that claim;
-- * resubscribe (SuppressSending false) → clear unsubscribed_at (nothing is re-armed);
-- * a Click on a Flow D email → cancel later Flow D reminders (they went to reorder).
create function public.tk_postmark_event(p jsonb) returns jsonb
language plpgsql set search_path = '' as $$
declare
  v_type text := p ->> 'RecordType';
  v_msg text := nullif(p ->> 'MessageID', '');
  v_email text := lower(btrim(coalesce(p ->> 'Recipient', p ->> 'Email', '')));
  v_claim uuid;
  v_event bigint;
  v_effect text := 'stored';
  v_n int;
begin
  if v_type is null then
    return jsonb_build_object('result', 'invalid');
  end if;

  select s.claim_id into v_claim from marketing.tk_email_sends s where s.postmark_message_id = v_msg limit 1;
  if v_claim is null and (p -> 'Metadata' ->> 'claim_id') ~ '^[0-9a-f-]{36}$' then
    select c.id into v_claim from marketing.tk_claims c where c.id = (p -> 'Metadata' ->> 'claim_id')::uuid;
  end if;
  if v_claim is null and v_email <> '' then
    select c.id into v_claim from marketing.tk_claims c where c.email = v_email;
  end if;

  insert into marketing.tk_email_events (postmark_message_id, record_type, email, payload, claim_id, payload_md5)
  values (v_msg, v_type, nullif(v_email, ''), p, v_claim, md5(p::text))
  on conflict (payload_md5) do nothing
  returning id into v_event;
  if v_event is null then
    return jsonb_build_object('result', 'duplicate');
  end if;
  if v_claim is null then
    return jsonb_build_object('result', 'ok', 'effect', 'no_claim');
  end if;

  if (v_type = 'SubscriptionChange' and coalesce((p ->> 'SuppressSending')::boolean, false))
     or (v_type = 'Bounce' and p ->> 'Type' in ('HardBounce', 'SpamComplaint', 'BadEmailAddress', 'ManuallyDeactivated'))
     or v_type = 'SpamComplaint' then
    update marketing.tk_claims c set unsubscribed_at = coalesce(c.unsubscribed_at, now()) where c.id = v_claim;
    update marketing.tk_email_sends s set status = 'cancelled', error = 'unsubscribed'
    where s.claim_id = v_claim and s.status = 'scheduled';
    get diagnostics v_n = row_count;
    insert into marketing.tk_claim_events (claim_id, event, detail)
    values (v_claim, 'email_suppressed', jsonb_build_object('record_type', v_type, 'bounce_type', p ->> 'Type',
                                                            'reason', p ->> 'SuppressionReason', 'cancelled', v_n));
    v_effect := 'suppressed';
  elsif v_type = 'SubscriptionChange' then
    update marketing.tk_claims c set unsubscribed_at = null where c.id = v_claim and c.unsubscribed_at is not null;
    if found then
      insert into marketing.tk_claim_events (claim_id, event, detail)
      values (v_claim, 'email_reactivated', jsonb_build_object('origin', p ->> 'Origin'));
      v_effect := 'reactivated';
    end if;
  elsif v_type = 'Click' and exists (
    select 1 from marketing.tk_email_sends s join marketing.tk_email_steps st on st.step_key = s.step_key
    where s.postmark_message_id = v_msg and st.flow = 'D'
  ) then
    update marketing.tk_email_sends s set status = 'cancelled', error = 'reorder_click'
    where s.claim_id = v_claim and s.status = 'scheduled'
      and s.step_key in (select st.step_key from marketing.tk_email_steps st where st.flow = 'D');
    v_effect := 'flow_d_stopped';
  end if;

  return jsonb_build_object('result', 'ok', 'effect', v_effect);
end $$;

-- ---------------------------------------------------------------- grants

revoke all on function public.tk_drip_due(jsonb) from public, anon, authenticated;
revoke all on function public.tk_drip_mark(jsonb) from public, anon, authenticated;
revoke all on function public.tk_postmark_event(jsonb) from public, anon, authenticated;
grant execute on function public.tk_drip_due(jsonb) to service_role;
grant execute on function public.tk_drip_mark(jsonb) to service_role;
grant execute on function public.tk_postmark_event(jsonb) to service_role;

commit;
