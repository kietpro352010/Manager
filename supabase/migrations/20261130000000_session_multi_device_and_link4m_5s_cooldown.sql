-- Migration: 20261130000000_session_multi_device_and_link4m_5s_cooldown.sql
-- Purpose:
--   1. Ensure public.manager_sessions permits concurrent multi-device logins per user/admin
--      (drop any legacy unique constraint/index solely on user_id or username while preserving token_hash PK).
--   2. Update Link4M atomic RPC cooldown from interval '2 hours' to interval '5 seconds'.

BEGIN;

DO $$
DECLARE
  v_con record;
  v_idx record;
BEGIN
  IF to_regclass('public.manager_sessions') IS NOT NULL THEN
    -- Drop any accidental unique constraint solely on user_id or username
    FOR v_con IN
      SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'public'
        AND t.relname = 'manager_sessions'
        AND c.contype = 'u'
        AND (
          SELECT array_agg(a.attname::text ORDER BY k.ord)
          FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        ) IN (ARRAY['user_id'], ARRAY['username'])
    LOOP
      EXECUTE format('ALTER TABLE public.manager_sessions DROP CONSTRAINT IF EXISTS %I', v_con.conname);
    END LOOP;

    -- Drop any standalone unique index solely on user_id or username
    FOR v_idx IN
      SELECT i.relname AS index_name
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_class i ON i.oid = ix.indexrelid
      LEFT JOIN pg_constraint c ON c.conindid = ix.indexrelid
      WHERE n.nspname = 'public'
        AND t.relname = 'manager_sessions'
        AND ix.indisunique
        AND NOT ix.indisprimary
        AND c.oid IS NULL
        AND (
          SELECT array_agg(a.attname::text ORDER BY k.ord)
          FROM unnest(ix.indkey::smallint[]) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
        ) IN (ARRAY['user_id'], ARRAY['username'])
    LOOP
      EXECUTE format('DROP INDEX IF EXISTS public.%I', v_idx.index_name);
    END LOOP;
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_manager_sessions_user_id ON public.manager_sessions(user_id);

CREATE OR REPLACE FUNCTION public.start_manager_link4m_attempt(
  p_attempt_id text,
  p_token_hash text,
  p_username text,
  p_vietnam_date text,
  p_daily_limit integer DEFAULT 2,
  p_reward_hours integer DEFAULT 12,
  p_ip_address text DEFAULT '',
  p_provider_reference text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $l4m_start$
DECLARE
  v_username text := lower(btrim(p_username));
  v_resolved_username text;
  v_user record;
  v_today_count integer;
  v_last_rewarded_at timestamptz;
  v_active_attempt record;
  v_now timestamptz := now();
  v_vn_date text;
  v_expires_at timestamptz := v_now + interval '15 minutes';
  v_limit integer := GREATEST(1, LEAST(10, COALESCE(p_daily_limit, 2)));
  v_hours integer := GREATEST(1, LEAST(48, COALESCE(p_reward_hours, 12)));
BEGIN
  IF p_attempt_id IS NULL OR btrim(p_attempt_id) = '' OR
     p_token_hash IS NULL OR btrim(p_token_hash) = '' OR
     p_username IS NULL OR btrim(p_username) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_ARGUMENTS', 'message', 'Tham số đầu vào không được để trống hoặc NULL.');
  END IF;

  v_vn_date := COALESCE(NULLIF(btrim(p_vietnam_date), ''), to_char((v_now AT TIME ZONE 'Asia/Ho_Chi_Minh')::date, 'YYYY-MM-DD'));

  -- 1. Consistent locking order: Always lock manager_users first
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
    RETURN jsonb_build_object('ok', false, 'error', 'USER_LOCKED', 'message', 'Tài khoản không ở trạng thái hợp lệ để vượt link nhận thưởng.');
  END IF;

  v_resolved_username := lower(btrim(v_user.username));

  -- 2. Lock manager_link4m_attempts second; reuse ONLY attempts that have a persisted provider_short_url
  SELECT * INTO v_active_attempt
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (v_resolved_username, v_username)
    AND status = 'pending'
    AND expires_at > v_now
    AND NULLIF(btrim(COALESCE(provider_short_url, '')), '') IS NOT NULL
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'ok', true,
      'reused', true,
      'attemptId', v_active_attempt.attempt_id,
      'expiresAt', v_active_attempt.expires_at,
      'providerUrl', v_active_attempt.provider_short_url,
      'isPermanent', COALESCE(v_user.is_permanent, false),
      'supportMode', COALESCE(v_user.is_permanent, false)
    );
  END IF;

  SELECT rewarded_at INTO v_last_rewarded_at
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (v_resolved_username, v_username)
    AND status = 'rewarded'
  ORDER BY rewarded_at DESC NULLS LAST
  LIMIT 1;

  IF v_last_rewarded_at IS NOT NULL AND (v_now - v_last_rewarded_at) < interval '5 seconds' THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'COOLDOWN',
      'message', 'Khoảng cách giữa 2 lần vượt link tối thiểu là 5 giây.',
      'cooldownRemainingMs', GREATEST(0, EXTRACT(EPOCH FROM ((v_last_rewarded_at + interval '5 seconds') - v_now)) * 1000)
    );
  END IF;

  SELECT count(*) INTO v_today_count
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (v_resolved_username, v_username)
    AND vietnam_date = v_vn_date
    AND status = 'rewarded';

  IF v_today_count >= v_limit THEN
    RETURN jsonb_build_object(
      'ok', false,
      'error', 'DAILY_LIMIT_REACHED',
      'count', v_today_count,
      'limit', v_limit,
      'message', 'Đã hết lượt vượt link hôm nay (' || v_today_count || '/' || v_limit || ' lượt). Làm mới lúc 00:00 VN.'
    );
  END IF;

  INSERT INTO public.manager_link4m_attempts (
    attempt_id, username, user_id, token_hash, status, vietnam_date, daily_date,
    created_at, expires_at, reward_hours, ip_address, provider_reference, sync_status
  ) VALUES (
    p_attempt_id, v_resolved_username, v_user.id, p_token_hash, 'pending', v_vn_date, v_vn_date,
    v_now, v_expires_at, CASE WHEN v_user.is_permanent IS TRUE THEN 0 ELSE v_hours END, COALESCE(p_ip_address, ''), COALESCE(p_provider_reference, ''), 'synced'
  );

  RETURN jsonb_build_object(
    'ok', true,
    'reused', false,
    'attemptId', p_attempt_id,
    'todayCount', v_today_count,
    'remaining', v_limit - v_today_count,
    'expiresAt', v_expires_at,
    'isPermanent', COALESCE(v_user.is_permanent, false),
    'supportMode', COALESCE(v_user.is_permanent, false)
  );
END;
$l4m_start$;
REVOKE ALL ON FUNCTION public.start_manager_link4m_attempt(text,text,text,text,integer,integer,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.start_manager_link4m_attempt(text,text,text,text,integer,integer,text,text) TO service_role;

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
BEGIN
  IF p_attempt_id IS NULL OR btrim(p_attempt_id) = '' OR
     p_token_hash IS NULL OR btrim(p_token_hash) = '' OR
     p_username IS NULL OR btrim(p_username) = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'INVALID_ARGUMENTS', 'message', 'Tham số đầu vào không được để trống hoặc NULL.');
  END IF;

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
    UPDATE public.manager_link4m_attempts SET status = 'expired', failure_reason = 'Phiên vượt link đã quá hạn hoặc thiếu thời hạn.' WHERE attempt_id = p_attempt_id;
    RETURN jsonb_build_object('ok', false, 'error', 'ATTEMPT_EXPIRED', 'message', 'Phiên vượt link đã hết hạn thời gian thực hiện.');
  END IF;

  IF v_user.is_permanent IS TRUE THEN
    UPDATE public.manager_link4m_attempts
    SET status = 'rewarded',
        verified_at = COALESCE(verified_at, v_now),
        rewarded_at = v_now,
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

  -- ENT-03: Re-check 5s cooldown and daily limit inside claim transaction under FOR UPDATE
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

  SELECT GREATEST(1, LEAST(10, COALESCE((value->>'dailyLimit')::integer, 2)))
  INTO v_daily_limit
  FROM public.manager_settings
  WHERE key = 'link4m_runtime'
  LIMIT 1;
  v_daily_limit := COALESCE(v_daily_limit, 2);

  SELECT count(*) INTO v_today_count
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (v_resolved_username, v_username)
    AND vietnam_date = v_vn_date
    AND status = 'rewarded';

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
BEGIN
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

  -- ENT-03: Re-check 5s cooldown and daily limit under FOR UPDATE lock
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

  SELECT GREATEST(1, LEAST(10, COALESCE((value->>'dailyLimit')::integer, 2)))
  INTO v_daily_limit
  FROM public.manager_settings
  WHERE key = 'link4m_runtime'
  LIMIT 1;
  v_daily_limit := COALESCE(v_daily_limit, 2);

  SELECT count(*) INTO v_today_count
  FROM public.manager_link4m_attempts
  WHERE lower(btrim(username)) IN (lower(btrim(v_user.username)), v_clean_user)
    AND vietnam_date = v_vn_date
    AND status = 'rewarded';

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
VALUES ('20261130000000_session_multi_device_and_link4m_5s_cooldown')
ON CONFLICT (version) DO NOTHING;

COMMIT;

NOTIFY pgrst, 'reload schema';
