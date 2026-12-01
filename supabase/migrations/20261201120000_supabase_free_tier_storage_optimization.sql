-- Migration: 20261201120000_supabase_free_tier_storage_optimization.sql
-- Purpose:
--   Optimize Supabase Free Tier storage footprint (500 MB DB cap, 5 GB egress, Nano IO):
--     1. Upgrade public.prune_manager_historical_data() with bounded per-bot window caps
--        (<=50 bot_chat_logs, <=50 bot_event_logs, <=30 bot_position_logs), shortened log TTLs
--        (24h chat, 3d events/positions, 7d BOT audit logs, 30d general audit logs <=2000 non-key rows),
--        and cleanup for manager_locks (lease_until), manager_pending_allocations,
--        manager_key_usage_transactions, expired manager_sessions, orphaned revocations,
--        manager_commands, manager_outbox_queue, and manager_link4m_attempts.
--     2. Set 35-day purge_at upon shortlink reward claim in claim_manager_link4m_reward and
--        manager_complete_link4m_reward (while abandoned/expired attempts purge in 2 days).

BEGIN;

CREATE INDEX IF NOT EXISTS idx_link4m_attempts_purge_at ON public.manager_link4m_attempts(purge_at);

CREATE OR REPLACE FUNCTION public.prune_manager_historical_data()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $prune$
DECLARE
  v_now timestamptz := now();
  v_now_ms bigint := (EXTRACT(EPOCH FROM v_now) * 1000)::bigint;
  v_deleted_tx integer := 0;
  v_deleted_key_tx integer := 0;
  v_deleted_sessions integer := 0;
  v_deleted_rev integer := 0;
  v_deleted_outbox integer := 0;
  v_deleted_alloc integer := 0;
  v_deleted_cmds integer := 0;
  v_deleted_locks integer := 0;
  v_deleted_links integer := 0;
  v_deleted_chat integer := 0;
  v_deleted_events integer := 0;
  v_deleted_pos integer := 0;
  v_deleted_audit integer := 0;
  v_extra integer := 0;
BEGIN
  DELETE FROM public.manager_users_write_transactions
  WHERE created_at < v_now - interval '24 hours';
  GET DIAGNOSTICS v_deleted_tx = ROW_COUNT;

  DELETE FROM public.manager_key_usage_transactions
  WHERE created_at < v_now - interval '7 days';
  GET DIAGNOSTICS v_deleted_key_tx = ROW_COUNT;

  DELETE FROM public.manager_sessions
  WHERE expires_at > 0 AND expires_at < v_now_ms;
  GET DIAGNOSTICS v_deleted_sessions = ROW_COUNT;

  DELETE FROM public.manager_session_revocations r
  WHERE r.revoked_at < v_now - interval '31 days'
     OR (
       r.revoked_at < v_now - interval '1 day'
       AND NOT EXISTS (
         SELECT 1 FROM public.manager_sessions ms WHERE ms.token_hash = r.token_hash
       )
     );
  GET DIAGNOSTICS v_deleted_rev = ROW_COUNT;

  DELETE FROM public.manager_outbox_queue
  WHERE status IN ('completed', 'dead_letter')
    AND updated_at < v_now - interval '24 hours';
  GET DIAGNOSTICS v_deleted_outbox = ROW_COUNT;

  DELETE FROM public.manager_pending_allocations
  WHERE status IN ('completed', 'cancelled', 'failed')
    AND updated_at < v_now - interval '2 days';
  GET DIAGNOSTICS v_deleted_alloc = ROW_COUNT;

  DELETE FROM public.manager_commands
  WHERE (status IN ('completed', 'failed', 'expired') AND created_at < v_now - interval '5 minutes')
     OR created_at < v_now - interval '2 days';
  GET DIAGNOSTICS v_deleted_cmds = ROW_COUNT;

  DELETE FROM public.manager_locks
  WHERE lease_until < v_now;
  GET DIAGNOSTICS v_deleted_locks = ROW_COUNT;

  DELETE FROM public.manager_link4m_attempts
  WHERE (purge_at IS NOT NULL AND purge_at < v_now)
     OR (status IN ('pending', 'expired') AND expires_at < v_now - interval '2 days')
     OR created_at < v_now - interval '45 days';
  GET DIAGNOSTICS v_deleted_links = ROW_COUNT;

  DELETE FROM public.bot_chat_logs
  WHERE created_at < v_now - interval '24 hours';
  GET DIAGNOSTICS v_deleted_chat = ROW_COUNT;

  DELETE FROM public.bot_chat_logs
  WHERE id IN (
    SELECT id FROM (
      SELECT id, row_number() OVER (PARTITION BY bot_id ORDER BY created_at DESC, id DESC) AS rn
      FROM public.bot_chat_logs
    ) ranked
    WHERE ranked.rn > 50
  );
  GET DIAGNOSTICS v_extra = ROW_COUNT;
  v_deleted_chat := v_deleted_chat + v_extra;

  DELETE FROM public.bot_event_logs
  WHERE created_at < v_now - interval '3 days';
  GET DIAGNOSTICS v_deleted_events = ROW_COUNT;

  DELETE FROM public.bot_event_logs
  WHERE id IN (
    SELECT id FROM (
      SELECT id, row_number() OVER (PARTITION BY bot_id ORDER BY created_at DESC, id DESC) AS rn
      FROM public.bot_event_logs
    ) ranked
    WHERE ranked.rn > 50
  );
  GET DIAGNOSTICS v_extra = ROW_COUNT;
  v_deleted_events := v_deleted_events + v_extra;

  DELETE FROM public.bot_position_logs
  WHERE changed_at < v_now - interval '3 days';
  GET DIAGNOSTICS v_deleted_pos = ROW_COUNT;

  DELETE FROM public.bot_position_logs
  WHERE id IN (
    SELECT id FROM (
      SELECT id, row_number() OVER (PARTITION BY bot_id ORDER BY changed_at DESC, id DESC) AS rn
      FROM public.bot_position_logs
    ) ranked
    WHERE ranked.rn > 30
  );
  GET DIAGNOSTICS v_extra = ROW_COUNT;
  v_deleted_pos := v_deleted_pos + v_extra;

  DELETE FROM public.audit_logs
  WHERE timestamp < v_now - interval '30 days'
     OR (upper(COALESCE(category, '')) = 'BOT' AND timestamp < v_now - interval '7 days');
  GET DIAGNOSTICS v_deleted_audit = ROW_COUNT;

  DELETE FROM public.audit_logs
  WHERE upper(COALESCE(action, '')) NOT IN ('KEY_REDEEMED', 'USER_REDEEM_KEY', 'REDEEM_KEY')
    AND id IN (
      SELECT id FROM (
        SELECT id, row_number() OVER (ORDER BY timestamp DESC, id DESC) AS rn
        FROM public.audit_logs
      ) ranked
      WHERE ranked.rn > 2000
    );
  GET DIAGNOSTICS v_extra = ROW_COUNT;
  v_deleted_audit := v_deleted_audit + v_extra;

  RETURN jsonb_build_object(
    'ok', true,
    'deleted_write_transactions', v_deleted_tx,
    'deleted_key_transactions', v_deleted_key_tx,
    'deleted_sessions', v_deleted_sessions,
    'deleted_session_revocations', v_deleted_rev,
    'deleted_outbox_items', v_deleted_outbox,
    'deleted_pending_allocations', v_deleted_alloc,
    'deleted_commands', v_deleted_cmds,
    'deleted_locks', v_deleted_locks,
    'deleted_link_attempts', v_deleted_links,
    'deleted_chat_logs', v_deleted_chat,
    'deleted_event_logs', v_deleted_events,
    'deleted_position_logs', v_deleted_pos,
    'deleted_audit_logs', v_deleted_audit
  );
END;
$prune$;

REVOKE ALL ON FUNCTION public.prune_manager_historical_data() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.prune_manager_historical_data() TO service_role;

CREATE OR REPLACE FUNCTION public.claim_manager_link4m_reward(
  p_attempt_id text,
  p_token_hash text,
  p_username text,
  p_reward_hours integer DEFAULT 12,
  p_provider_reference text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $l4m_claim$
DECLARE
  v_username text := lower(btrim(p_username));
  v_resolved_username text;
  v_user record;
  v_attempt record;
  v_now timestamptz := now();
  v_vn_date text := to_char((v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD');
  v_daily_limit integer := 2;
  v_today_count integer := 0;
  v_last_rewarded_at timestamptz;
  v_current_expires_at timestamptz;
  v_new_expires_at timestamptz;
  v_new_revision bigint;
  v_reward_hours integer;
  v_reward_interval interval;
  v_is_vuotnhanh boolean := (left(COALESCE(btrim(p_attempt_id), ''), 3) = 'vn_');
  v_quota_scope text := 'per_provider';
BEGIN
  IF p_attempt_id IS NULL OR btrim(p_attempt_id) = '' OR
     p_token_hash IS NULL OR btrim(p_token_hash) = '' OR
     p_username IS NULL OR btrim(p_username) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_ARGUMENTS', 'message', 'Tham số đầu vào không được để trống hoặc NULL.');
  END IF;

  -- 1. Consistent locking order: Lock manager_users FIRST across all RPCs
  SELECT * INTO v_user
  FROM public.manager_users
  WHERE lower(btrim(username)) = v_username
     OR id = btrim(p_username)
     OR discord_user_id = btrim(p_username)
  FOR UPDATE
  LIMIT 1;

  IF NOT FOUND OR v_user.username IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'error', 'USER_NOT_FOUND', 'message', 'Tài khoản người dùng không tồn tại.');
  END IF;

  IF v_user.status IS NULL OR lower(btrim(v_user.status)) NOT IN ('active', 'expired', 'grace_period', 'expiring') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'USER_LOCKED', 'message', 'Tài khoản không ở trạng thái hợp lệ để nhận thưởng.');
  END IF;

  v_resolved_username := lower(btrim(v_user.username));

  -- 2. Lock manager_link4m_attempts SECOND
  SELECT * INTO v_attempt
  FROM public.manager_link4m_attempts
  WHERE attempt_id = p_attempt_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'ATTEMPT_NOT_FOUND', 'message', 'Không tìm thấy phiên vượt link này.');
  END IF;

  IF v_attempt.token_hash IS DISTINCT FROM p_token_hash THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_TOKEN', 'message', 'Mã bảo mật phiên vượt link không hợp lệ.');
  END IF;

  IF lower(btrim(COALESCE(v_attempt.username, ''))) NOT IN (v_resolved_username, v_username)
     AND COALESCE(v_attempt.user_id, '') IS DISTINCT FROM v_user.id THEN
    RETURN jsonb_build_object('ok', false, 'error', 'USER_MISMATCH', 'message', 'Phiên vượt link không thuộc về tài khoản này.');
  END IF;

  IF v_attempt.status = 'rewarded' THEN
    RETURN jsonb_build_object(
      'ok', true,
      'replayed', true,
      'permanent', COALESCE(v_user.is_permanent, false),
      'supportAdmin', COALESCE(v_user.is_permanent, false),
      'addedHours', CASE WHEN v_user.is_permanent IS TRUE THEN 0 ELSE COALESCE(v_attempt.reward_hours, p_reward_hours, 12) END,
      'expiresAt', v_user.expires_at,
      'message', CASE WHEN v_user.is_permanent IS TRUE THEN 'Cảm ơn bạn đã vượt link ủng hộ Admin! (Tài khoản VIP Vĩnh viễn không cộng thêm thời gian.)' ELSE 'Phiên vượt link này đã nhận thưởng trước đó.' END
    );
  END IF;

  IF v_attempt.status NOT IN ('pending', 'verified') THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_STATUS', 'message', 'Trạng thái phiên không hợp lệ: ' || COALESCE(v_attempt.status, 'NULL'));
  END IF;

  IF v_attempt.expires_at IS NULL OR v_attempt.expires_at <= v_now THEN
    UPDATE public.manager_link4m_attempts
    SET status = 'expired',
        purge_at = COALESCE(purge_at, v_now + interval '2 days'),
        failure_reason = 'Phiên vượt link đã quá hạn hoặc thiếu thời hạn.'
    WHERE attempt_id = p_attempt_id;
    RETURN jsonb_build_object('ok', false, 'error', 'ATTEMPT_EXPIRED', 'message', 'Phiên vượt link đã hết hạn thời gian thực hiện.');
  END IF;

  IF v_user.is_permanent IS TRUE THEN
    UPDATE public.manager_link4m_attempts
    SET status = 'rewarded',
        verified_at = COALESCE(verified_at, v_now),
        rewarded_at = v_now,
        purge_at = v_now + interval '35 days',
        sync_status = 'synced',
        failure_reason = 'Vượt link ủng hộ Admin (VIP Vĩnh viễn không cộng thêm thời gian).'
    WHERE attempt_id = p_attempt_id;
    RETURN jsonb_build_object(
      'ok', true,
      'permanent', true,
      'supportAdmin', true,
      'addedHours', 0,
      'expiresAt', NULL,
      'message', 'Cảm ơn bạn đã vượt link ủng hộ Admin! (Tài khoản VIP Vĩnh viễn không cộng thêm thời gian.)'
    );
  END IF;

  SELECT rewarded_at INTO v_last_rewarded_at
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (v_resolved_username, v_username)
    AND status = 'rewarded'
    AND attempt_id <> p_attempt_id
  ORDER BY rewarded_at DESC NULLS LAST
  LIMIT 1;

  IF v_last_rewarded_at IS NOT NULL AND (v_now - v_last_rewarded_at) < interval '5 seconds' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'COOLDOWN',
      'message', 'Khoảng cách giữa 2 lần vượt link tối thiểu là 5 giây.'
    );
  END IF;

  SELECT GREATEST(1, LEAST(10, COALESCE((value->>'dailyLimit')::integer, 2))),
         lower(COALESCE(NULLIF(btrim(value->>'quotaScope'), ''), 'per_provider'))
  INTO v_daily_limit, v_quota_scope
  FROM public.manager_settings
  WHERE key = 'link4m_runtime'
  LIMIT 1;
  v_daily_limit := COALESCE(v_daily_limit, 2);
  v_quota_scope := CASE WHEN COALESCE(v_quota_scope, '') = 'shared' THEN 'shared' ELSE 'per_provider' END;

  SELECT count(*) INTO v_today_count
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (v_resolved_username, v_username)
    AND vietnam_date = v_vn_date
    AND status = 'rewarded'
    AND (
      v_quota_scope = 'shared'
      OR (left(COALESCE(attempt_id, ''), 3) = 'vn_') = v_is_vuotnhanh
    );

  IF v_today_count >= v_daily_limit THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'DAILY_LIMIT_REACHED',
      'count', v_today_count,
      'limit', v_daily_limit,
      'message', 'Đã hết lượt vượt link hôm nay (' || v_today_count || '/' || v_daily_limit || ' lượt).'
    );
  END IF;

  v_reward_hours := GREATEST(1, LEAST(48, COALESCE(v_attempt.reward_hours, p_reward_hours, 12)));
  v_reward_interval := (v_reward_hours || ' hours')::interval;

  v_current_expires_at := v_user.expires_at;
  IF v_current_expires_at > v_now THEN
    v_new_expires_at := v_current_expires_at + v_reward_interval;
  ELSE
    v_new_expires_at := v_now + v_reward_interval;
  END IF;

  UPDATE public.manager_users
  SET expires_at = v_new_expires_at,
      status = CASE WHEN lower(COALESCE(v_user.status, '')) IN ('expired', 'grace_period', 'expiring') THEN 'active' ELSE v_user.status END,
      updated_at = v_now
  WHERE username = v_user.username;
  SELECT revision INTO v_new_revision FROM public.manager_user_state WHERE singleton = true;

  UPDATE public.manager_link4m_attempts
  SET status = 'rewarded',
      verified_at = COALESCE(verified_at, v_now),
      rewarded_at = v_now,
      purge_at = v_now + interval '35 days',
      sync_status = 'synced',
      provider_reference = COALESCE(NULLIF(p_provider_reference, ''), provider_reference)
  WHERE attempt_id = p_attempt_id;

  RETURN jsonb_build_object(
    'ok', true,
    'username', v_resolved_username,
    'addedHours', v_reward_hours,
    'expiresAt', v_new_expires_at,
    'userRevision', v_new_revision,
    'message', 'Đã cộng thành công ' || v_reward_hours || ' giờ sử dụng vào tài khoản!'
  );
END;
$l4m_claim$;
REVOKE ALL ON FUNCTION public.claim_manager_link4m_reward(text,text,text,integer,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_manager_link4m_reward(text,text,text,integer,text) TO service_role;

CREATE OR REPLACE FUNCTION public.manager_complete_link4m_reward(
  p_attempt_id text,
  p_user_id text,
  p_access_values jsonb,
  p_worker_ids text[],
  p_actor_id text DEFAULT ''
)
RETURNS SETOF public.manager_link4m_attempts
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $complete_reward$
DECLARE
  v_attempt public.manager_link4m_attempts;
  v_clean_user text := lower(trim(COALESCE(p_user_id, '')));
  v_hint_username text := lower(trim(COALESCE(p_access_values->>'username', '')));
  v_target_username text;
  v_target_id text;
  v_now timestamptz := now();
  v_vn_date text := to_char((v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD');
  v_daily_limit integer := 2;
  v_today_count integer := 0;
  v_last_rewarded_at timestamptz;
  v_user public.manager_users;
  v_worker_json jsonb := to_jsonb(COALESCE(p_worker_ids, ARRAY[]::text[]));
  v_worker_count integer := COALESCE(array_length(p_worker_ids, 1), 0);
  v_is_vuotnhanh boolean := (left(COALESCE(btrim(p_attempt_id), ''), 3) = 'vn_');
  v_quota_scope text := 'per_provider';
BEGIN
  -- ENT-10: Always lock manager_users FIRST
  SELECT * INTO v_user
  FROM public.manager_users
  WHERE id = p_user_id
     OR lower(username) = v_clean_user
     OR (v_hint_username <> '' AND lower(username) = v_hint_username)
     OR discord_user_id = p_user_id
  FOR UPDATE
  LIMIT 1;

  IF NOT FOUND OR v_user.username IS NULL THEN
    RAISE EXCEPTION 'Không tìm thấy tài khoản người dùng để cộng thưởng Link4M.';
  END IF;

  IF v_user.status IS NULL OR lower(btrim(v_user.status)) NOT IN ('active', 'expired', 'grace_period', 'expiring') THEN
    RAISE EXCEPTION 'Tài khoản người dùng đang bị khóa hoặc không hợp lệ.';
  END IF;

  -- ENT-03: Re-check cooldown and daily limit under FOR UPDATE lock
  SELECT rewarded_at INTO v_last_rewarded_at
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (lower(btrim(v_user.username)), v_clean_user)
    AND status = 'rewarded'
    AND attempt_id <> p_attempt_id
  ORDER BY rewarded_at DESC NULLS LAST
  LIMIT 1;

  IF v_last_rewarded_at IS NOT NULL AND (v_now - v_last_rewarded_at) < interval '5 seconds' THEN
    RAISE EXCEPTION 'Khoảng cách giữa 2 lần vượt link tối thiểu là 5 giây.';
  END IF;

  SELECT GREATEST(1, LEAST(10, COALESCE((value->>'dailyLimit')::integer, 2))),
         lower(COALESCE(NULLIF(btrim(value->>'quotaScope'), ''), 'per_provider'))
  INTO v_daily_limit, v_quota_scope
  FROM public.manager_settings
  WHERE key = 'link4m_runtime'
  LIMIT 1;
  v_daily_limit := COALESCE(v_daily_limit, 2);
  v_quota_scope := CASE WHEN COALESCE(v_quota_scope, '') = 'shared' THEN 'shared' ELSE 'per_provider' END;

  SELECT count(*) INTO v_today_count
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (lower(btrim(v_user.username)), v_clean_user)
    AND vietnam_date = v_vn_date
    AND status = 'rewarded'
    AND (
      v_quota_scope = 'shared'
      OR (left(COALESCE(attempt_id, ''), 3) = 'vn_') = v_is_vuotnhanh
    );

  IF v_today_count >= v_daily_limit THEN
    RAISE EXCEPTION 'Đã hết lượt vượt link hôm nay (%/% lượt).', v_today_count, v_daily_limit;
  END IF;

  v_target_username := COALESCE(
    NULLIF(v_user.username, ''),
    NULLIF(v_hint_username, ''),
    CASE WHEN left(v_clean_user, 4) = 'usr_' THEN substring(v_clean_user FROM 5) ELSE v_clean_user END
  );
  v_target_id := COALESCE(
    NULLIF(v_user.id, ''),
    CASE WHEN left(lower(trim(COALESCE(p_user_id, ''))), 4) = 'usr_' THEN trim(p_user_id) ELSE 'usr_' || v_target_username END
  );

  IF p_worker_ids IS NOT NULL AND v_worker_count > 0
     AND EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'manager_assignments') THEN
    IF EXISTS (
      SELECT 1 FROM public.manager_assignments ma
      WHERE ma.worker_id = ANY(p_worker_ids)
        AND ma.user_id NOT IN (v_clean_user, v_target_id, v_target_username, lower(v_target_username), lower(v_target_id))
    ) THEN
      RAISE EXCEPTION 'BOT_OWNERSHIP_CONFLICT: Một hoặc nhiều bot đã thuộc sở hữu tài khoản khác.';
    END IF;
  END IF;

  UPDATE public.manager_link4m_attempts
  SET status = 'rewarded',
      rewarded_at = v_now,
      completed_at = v_now,
      purge_at = v_now + interval '35 days',
      sync_status = 'synced',
      verified_at = COALESCE(verified_at, v_now),
      updated_at = v_now
  WHERE attempt_id = p_attempt_id
    AND status = 'processing'
    AND (user_id IS NULL OR user_id = '' OR user_id = p_user_id)
  RETURNING * INTO v_attempt;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Phiên vượt link không ở trạng thái đang xử lý hoặc đã kết thúc.';
  END IF;

  UPDATE public.manager_users
  SET status = CASE WHEN lower(COALESCE(status, '')) IN ('expired', 'grace_period', 'expiring') THEN 'active' ELSE status END,
      expires_at = CASE
        WHEN p_access_values ? 'expires_at' THEN NULLIF(btrim(COALESCE(p_access_values->>'expires_at', '')), '')::timestamptz
        ELSE expires_at
      END,
      assigned_bot_ids = CASE
        WHEN v_worker_count > 0 THEN v_worker_json
        ELSE assigned_bot_ids
      END,
      bot_count = CASE
        WHEN v_worker_count > 0 THEN GREATEST(COALESCE(bot_count, 1), v_worker_count)
        ELSE bot_count
      END,
      updated_at = v_now
  WHERE username = v_user.username;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'manager_access') THEN
    INSERT INTO public.manager_access (
      user_id, role, status, is_permanent, expires_at, plan_name, note, updated_at
    ) VALUES (
      v_target_id,
      COALESCE(p_access_values->>'role', v_user.role, 'user'),
      'active',
      COALESCE((p_access_values->>'is_permanent')::boolean, v_user.is_permanent, false),
      CASE WHEN p_access_values ? 'expires_at' THEN NULLIF(btrim(COALESCE(p_access_values->>'expires_at', '')), '')::timestamptz ELSE v_user.expires_at END,
      COALESCE(p_access_values->>'plan_name', v_user.plan_name, 'Standard'),
      COALESCE(p_access_values->>'note', v_user.note, ''),
      v_now
    ) ON CONFLICT (user_id) DO UPDATE SET
      status = CASE WHEN lower(COALESCE(manager_access.status, '')) IN ('expired', 'grace_period', 'expiring') THEN 'active' ELSE manager_access.status END,
      expires_at = COALESCE(EXCLUDED.expires_at, manager_access.expires_at),
      updated_at = v_now;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'manager_assignments') THEN
    IF p_worker_ids IS NOT NULL AND v_worker_count > 0 THEN
      INSERT INTO public.manager_assignments (worker_id, user_id, assigned_by, assigned_at)
      SELECT w_id, v_target_id, COALESCE(NULLIF(p_actor_id, ''), v_clean_user), v_now
      FROM unnest(p_worker_ids) AS w_id
      WHERE NOT EXISTS (
        SELECT 1 FROM public.manager_assignments ma
        WHERE ma.worker_id = w_id
          AND ma.user_id IN (v_clean_user, v_target_id, v_target_username)
      );
    END IF;
  END IF;

  RETURN NEXT v_attempt;
END;
$complete_reward$;
REVOKE ALL ON FUNCTION public.manager_complete_link4m_reward(text, text, jsonb, text[], text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.manager_complete_link4m_reward(text, text, jsonb, text[], text) TO service_role;

INSERT INTO public.manager_schema_migrations (version)
VALUES ('20261201120000_supabase_free_tier_storage_optimization')
ON CONFLICT (version) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';
