'use strict';

const crypto = require('node:crypto');

function required(env, key, fallbackAlternatives = []) {
  const candidates = [key, ...fallbackAlternatives];
  for (const candidateKey of candidates) {
    const value = String(env[candidateKey] || '').trim();
    if (value && !/replace-with|example|changeme/i.test(value)) {
      return value;
    }
  }
  throw new Error(`${key} must be configured.`);
}

function positiveInt(value, fallback, min, max) {
  const text = String(value ?? '').trim();
  if (!/^\d+$/.test(text)) return fallback;
  const parsed = Number(text);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  throw new Error(`Boolean environment value is invalid: ${String(value).slice(0, 32)}`);
}

function isServerSupabaseKey(value) {
  const text = String(value || '').trim();
  if (text.startsWith('sb_secret_')) return true;
  const parts = text.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

function parseEncryptionKey(env) {
  const primary = String(env.MANAGER_MASTER_KEY || env.MANAGER_ENCRYPTION_KEY || '').trim();
  if (primary && !/replace-with|example|changeme/i.test(primary)) {
    if (primary.length === 64 && /^[a-fA-F0-9]+$/.test(primary)) {
      return Buffer.from(primary, 'hex');
    }
    if (primary.length === 44 && /^[A-Za-z0-9+/=]+$/.test(primary)) {
      try {
        const decoded = Buffer.from(primary, 'base64');
        if (decoded.length === 32) return decoded;
      } catch (_) {}
    }
    return crypto.createHash('sha256').update(primary).digest();
  }

  const fallback = String(env.SUPABASE_SECRET_KEY || env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_KEY || '').trim();
  if (fallback && !/replace-with|example|changeme/i.test(fallback)) {
    console.warn('[SECURITY WARNING]: Running with SUPABASE_SECRET_KEY as encryption fallback. Setting a dedicated, static MANAGER_MASTER_KEY is strongly recommended to protect encrypted Minecraft credentials across Supabase key rotations.');
    return crypto.createHash('sha256').update('kbot-cred-v1:' + fallback).digest();
  }

  throw new Error('MANAGER_MASTER_KEY or MANAGER_ENCRYPTION_KEY must be configured.');
}

function parsePreviousEncryptionKey(env) {
  const prev = String(env.MANAGER_MASTER_KEY_PREVIOUS || '').trim();
  if (!prev) return null;
  if (prev.length === 64 && /^[a-fA-F0-9]+$/.test(prev)) {
    return Buffer.from(prev, 'hex');
  }
  if (prev.length === 44 && /^[A-Za-z0-9+/=]+$/.test(prev)) {
    try {
      const decoded = Buffer.from(prev, 'base64');
      if (decoded.length === 32) return decoded;
    } catch (_) {}
  }
  return crypto.createHash('sha256').update(prev).digest();
}

function loadConfig(env = process.env) {
  const { detectHostRuntime, normalizePublicUrl, isPublicHttpsUrl } = require('./host-runtime');
  const hostRuntime = detectHostRuntime(env);

  const extraManagerUrls = [];
  const rawExtraUrls = `${String(env.MANAGER_URLS || '').trim()},${String(env.SECONDARY_MANAGER_URL || '').trim()}`;
  for (const part of rawExtraUrls.split(/[,\s]+/)) {
    const norm = normalizePublicUrl(part);
    if (norm && isPublicHttpsUrl(norm) && !extraManagerUrls.includes(norm)) {
      extraManagerUrls.push(norm);
    }
  }

  const rawNodeEnv = String(env.NODE_ENV ?? '').trim().toLowerCase();
  const isNodeTestContext = Boolean(env.NODE_TEST_CONTEXT || (!rawNodeEnv && process.env.NODE_TEST_CONTEXT));
  const nodeEnv = rawNodeEnv || (isNodeTestContext ? 'test' : 'production');
  const isProduction = nodeEnv === 'production';

  const encryptionKey = parseEncryptionKey(env);
  const previousEncryptionKey = parsePreviousEncryptionKey(env);

  const rawSessionSecret = String(env.MANAGER_SESSION_SECRET || '').trim();
  if (rawSessionSecret && rawSessionSecret.length < 16) {
    throw new Error('MANAGER_SESSION_SECRET must contain at least 16 characters when configured.');
  }
  const sessionSecret = rawSessionSecret ||
    crypto.createHash('sha256').update(Buffer.concat([encryptionKey, Buffer.from(':kbot_session_v11')])).digest('hex');
  const captchaRequired = bool(env.CAPTCHA_REQUIRED, isProduction);
  const rawCaptchaSecret = String(env.CAPTCHA_SECRET || '').trim();
  if (rawCaptchaSecret && rawCaptchaSecret.length < 16) {
    throw new Error('CAPTCHA_SECRET must contain at least 16 characters when configured.');
  }
  const captchaSecret = rawCaptchaSecret ||
    crypto.createHash('sha256').update(`${sessionSecret}:kbot_captcha_v1`).digest('hex');

  const adminRoleId = String(env.ADMIN_ROLE_ID || '').trim();
  const userRoleId = String(env.USER_ROLE_ID || '').trim();
  const adminUserId = String(env.ADMIN_DISCORD_USER_ID || env.ADMIN_USER_ID || env.DISCORD_ADMIN_USER_ID || env.DISCORD_ADMIN_ID || env.ADMIN_ID || '').trim();
  const adminUsername = String(env.ADMIN_USERNAME || 'admin').trim();
  const adminPassword = String(env.ADMIN_PASSWORD || '').trim();
  if (adminPassword && (adminPassword.length < 6 || adminPassword.length > 256)) {
    throw new Error('ADMIN_PASSWORD must contain 6–256 characters when configured.');
  }

  if (adminUserId && !/^\d{17,20}$/.test(adminUserId)) {
    throw new Error('ADMIN_DISCORD_USER_ID (or ADMIN_USER_ID) must be a valid Discord user ID (17-20 digits).');
  }
  if (adminRoleId && !/^\d{17,20}$/.test(adminRoleId)) {
    throw new Error('ADMIN_ROLE_ID must be a valid Discord role ID (17-20 digits) when configured.');
  }
  if (userRoleId && !/^\d{17,20}$/.test(userRoleId)) {
    throw new Error('USER_ROLE_ID must be a valid Discord role ID (17-20 digits) when configured.');
  }
  if (adminRoleId && userRoleId && adminRoleId === userRoleId) {
    throw new Error('ADMIN_ROLE_ID and USER_ROLE_ID must be different Discord role IDs.');
  }

  const discordToken = required(env, 'DISCORD_TOKEN');
  const discordEnabled = bool(env.DISCORD_ENABLED, true);

  let discordClientId = String(env.DISCORD_CLIENT_ID || '').trim();
  if (!discordClientId && discordToken) {
    try {
      const firstPart = discordToken.split('.')[0];
      const decoded = Buffer.from(firstPart, 'base64').toString('utf8');
      if (/^\d{17,20}$/.test(decoded)) {
        discordClientId = decoded;
      }
    } catch (_) {}
  }
  if (discordClientId && !/^\d{17,20}$/.test(discordClientId)) {
    throw new Error('DISCORD_CLIENT_ID must be a Discord application ID (17-20 digits).');
  }

  const discordGuildId = String(env.DISCORD_GUILD_ID || '').trim();
  if (discordGuildId && !/^\d{17,20}$/.test(discordGuildId)) {
    throw new Error('DISCORD_GUILD_ID must be the Discord server ID where this manager is allowed to operate (17-20 digits).');
  }

  const supabaseUrl = required(env, 'SUPABASE_URL').replace(/\/+$/, '');
  const isLoopbackSupabase = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(supabaseUrl);
  const isLocalOrTest = !isProduction || isLoopbackSupabase;
  if (!/^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(supabaseUrl) && !isLocalOrTest) {
    throw new Error('SUPABASE_URL must be a valid HTTPS project URL.');
  }

  const supabaseSecretKey = required(env, 'SUPABASE_SECRET_KEY', ['SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_KEY']);
  const allowLoopbackMockKey = !rawNodeEnv && isLoopbackSupabase;
  if (!isServerSupabaseKey(supabaseSecretKey) && isProduction && !allowLoopbackMockKey && !bool(env.KBOT_ALLOW_ANON_KEY, false)) {
    throw new Error('Configure a server-only SUPABASE_SECRET_KEY or legacy SUPABASE_SERVICE_ROLE_KEY; publishable/anon keys are not accepted in production.');
  }

  return Object.freeze({
    nodeEnv,
    host: env.HOST || '0.0.0.0',
    port: hostRuntime.port,
    platform: hostRuntime.platform,
    portSource: hostRuntime.portSource,
    discordToken,
    discordEnabled,
    discordClientId,
    discordGuildId,
    adminRoleId,
    userRoleId,
    adminUserId,
    adminUsername,
    adminPassword,
    supabaseUrl,
    supabaseSecretKey,
    encryptionKey,
    previousEncryptionKey,
    sessionSecret,
    captchaRequired,
    captchaSecret,
    masterKey: String(env.MANAGER_MASTER_KEY || env.MANAGER_ENCRYPTION_KEY || '').trim(),
    masterKeyPrevious: String(env.MANAGER_MASTER_KEY_PREVIOUS || '').trim(),
    renderApiKey: String(env.RENDER_API_KEY || '').trim(),
    renderApiBaseUrl: String(env.RENDER_API_BASE_URL || 'https://api.render.com/v1').replace(/\/+$/, ''),
    workerPollWaitMs: positiveInt(env.WORKER_POLL_WAIT_MS, 45000, 1000, 55000),
    commandResultTimeoutMs: positiveInt(env.COMMAND_RESULT_TIMEOUT_MS, 35000, 5000, 120000),
    publicBaseUrl: hostRuntime.publicBaseUrl,
    publicUrlSource: hostRuntime.publicUrlSource,
    managerUrls: Object.freeze(extraManagerUrls),
    link4mApiToken: String(env.LINK4M_API_KEY || env.LINK4M_API_TOKEN || '').trim(),
    link4mSecretKey: String(env.LINK4M_SECRET_KEY || '').trim(),
    link4mRewardEnabled: bool(env.LINK4M_REWARD_ENABLED, false),
    link4mRewardHours: positiveInt(env.LINK4M_REWARD_HOURS, 12, 1, 48),
    link4mDailyLimit: positiveInt(env.LINK4M_DAILY_LIMIT, 2, 1, 10),
    vuotnhanhApiToken: String(env.VUOTNHANH_API_KEY || env.VUOTNHANH_API_TOKEN || '').trim(),
    vuotnhanhRewardEnabled: bool(env.VUOTNHANH_REWARD_ENABLED, false),
    wispbyteCookie: String(env.WISPBYTE_COOKIE || '').trim(),
    wispbytePanelUrl: String(env.WISPBYTE_PANEL_URL || 'https://wispbyte.com/client').trim(),
    wispbyteAccountsJson: String(env.WISPBYTE_ACCOUNTS || '').trim(),
    wispbyteIntervalMs: positiveInt(env.WISPBYTE_KEEPALIVE_INTERVAL_MS, 86400000, 60000, 604800000),
    telegramBotToken: String(env.TELEGRAM_BOT_TOKEN || '').trim(),
    telegramChatId: String(env.TELEGRAM_CHAT_ID || '').trim(),
    webSessionTtlHours: positiveInt(env.WEB_SESSION_TTL_HOURS, 720, 1, 8760),
    botExpirationGraceHours: positiveInt(env.BOT_EXPIRATION_GRACE_HOURS, 6, 0, 720),
    maxLoginAttempts: positiveInt(env.MAX_LOGIN_ATTEMPTS, 5, 3, 20),
    loginWindowMs: positiveInt(env.LOGIN_WINDOW_MS, 15 * 60 * 1000, 60000, 3600000),
    gcIntervalMs: positiveInt(env.GC_INTERVAL_MS, 30000, 10000, 120000),
    ramWarningMb: positiveInt(env.RAM_WARNING_MB, 280, 100, 500),
    ramWatchdogLimitMb: positiveInt(env.RAM_WATCHDOG_LIMIT_MB, 450, 200, 510),
    logLevel: env.LOG_LEVEL || 'info'
  });
}

module.exports = { loadConfig, parseEncryptionKey, parsePreviousEncryptionKey };
