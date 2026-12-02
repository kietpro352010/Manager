'use strict';

async function getEffectiveAllowedGuildId(config, services) {
  if (config?.discordGuildId && String(config.discordGuildId).trim()) {
    return String(config.discordGuildId).trim();
  }
  try {
    const roleSettings = await services?.managerRuntimeSettings?.getRoleSettings?.();
    if (roleSettings?.guildId && String(roleSettings.guildId).trim()) {
      return String(roleSettings.guildId).trim();
    }
  } catch (_) {}
  try {
    const stored = await services?.accessStore?.getSetting?.('discord_access');
    if (stored?.guildId && String(stored.guildId).trim()) {
      return String(stored.guildId).trim();
    }
  } catch (_) {}
  return '';
}

function getConfiguredAdminUserId(services) {
  if (services?.config && services.config.adminUserId !== undefined) {
    return String(services.config.adminUserId || '').trim();
  }
  return String(services?.accessControl?.adminUserId || '').trim();
}

function isEnvDiscordAdmin(interactionOrUserId, services) {
  const userId = typeof interactionOrUserId === 'string'
    ? String(interactionOrUserId || '').trim()
    : String(interactionOrUserId?.user?.id || '').trim();
  if (!userId) return false;
  const configuredAdminId = getConfiguredAdminUserId(services);
  return Boolean(configuredAdminId && userId === configuredAdminId);
}

function isSuperAdmin(interaction, services, _resolvedAllowedGuildId = undefined) {
  if (!interaction?.guildId) return false;
  return isEnvDiscordAdmin(interaction, services);
}

function isUserAdmin(interaction, services, _user = null, _resolvedAllowedGuildId = undefined) {
  if (!interaction?.guildId) return false;
  return isEnvDiscordAdmin(interaction, services);
}

exports.getConfiguredAdminUserId = getConfiguredAdminUserId;
exports.isEnvDiscordAdmin = isEnvDiscordAdmin;
exports.isSuperAdmin = isSuperAdmin;
exports.isUserAdmin = isUserAdmin;
exports.getEffectiveAllowedGuildId = getEffectiveAllowedGuildId;

const { loadCommands } = require('../command-registry');
const { handlePanelInteraction, resolveLinkedUser, hasAuthorizedRole } = require('./panel-handler');

const commands = loadCommands();
const commandMap = new Map(commands.map((command) => [command.data.name, command]));

function isIgnorableDiscordError(err) {
  if (!err) return false;
  const code = err.code || err.rawError?.code;
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 10062 || // Unknown interaction (token expired > 3s)
    code === 40060 || // Interaction has already been acknowledged
    msg.includes('unknown interaction') ||
    msg.includes('already been acknowledged')
  );
}

async function safeDeferReply(interaction, options = { ephemeral: true }) {
  if (interaction.deferred || interaction.replied) return true;
  try {
    await interaction.deferReply(options);
    return true;
  } catch (err) {
    const code = err?.code || err?.rawError?.code;
    if (code === 10062 || code === 40060) return false;
    if (isIgnorableDiscordError(err)) return true;
    throw err;
  }
}

async function safeEditReply(interaction, payload) {
  try {
    if (interaction.deferred || interaction.replied) {
      return await interaction.editReply(payload);
    }
    return await interaction.reply(payload);
  } catch (err) {
    if (isIgnorableDiscordError(err)) return null;
    try {
      return await interaction.followUp({ ...payload, ephemeral: true });
    } catch (fErr) {
      if (!isIgnorableDiscordError(fErr)) throw fErr;
      return null;
    }
  }
}

function commandReply(message) {
  if (typeof message === 'string') return { content: message };
  return message;
}

async function rejectOutsideGuild(interaction, logger, allowedGuildOrConfig, services) {
  if (!interaction?.isChatInputCommand?.() && !interaction?.isButton?.() && !interaction?.isStringSelectMenu?.() && !interaction?.isModalSubmit?.()) {
    return false;
  }

  // Reject all direct messages (DMs) unconditionally (DISCORD-01)
  if (!interaction?.guildId) {
    logger?.warn?.('discord_interaction_dm_rejected', {
      actorId: interaction?.user?.id,
      interactionType: interaction?.commandName || interaction?.customId || 'unknown'
    });
    const reply = {
      content: 'This manager is available only in its configured Discord server (DMs are not supported).',
      allowedMentions: { parse: [] },
      ephemeral: true
    };
    await interaction?.reply?.(reply)?.catch?.(() => {});
    return true;
  }

  let allowedGuildId = '';
  if (typeof allowedGuildOrConfig === 'string') {
    allowedGuildId = allowedGuildOrConfig.trim();
    if (!allowedGuildId && services) {
      allowedGuildId = await getEffectiveAllowedGuildId(services?.config, services);
    }
  } else if (allowedGuildOrConfig && typeof allowedGuildOrConfig === 'object') {
    allowedGuildId = await getEffectiveAllowedGuildId(allowedGuildOrConfig, services);
  } else {
    allowedGuildId = await getEffectiveAllowedGuildId(services?.config, services);
  }

  // Fail-closed when no allowed guild is configured: ONLY allow /admin setup by configured adminUserId (DISCORD-01).
  if (!allowedGuildId) {
    const subcommand = interaction?.isChatInputCommand?.() && interaction.commandName === 'admin'
      ? (() => { try { return interaction.options?.getSubcommand?.(false); } catch { return null; } })()
      : null;
    const envServices = services?.config?.adminUserId !== undefined
      ? services
      : {
          ...(services || {}),
          config: {
            ...(allowedGuildOrConfig && typeof allowedGuildOrConfig === 'object' ? allowedGuildOrConfig : {}),
            ...(services?.config || {})
          }
        };
    const isBootstrapSetup = subcommand === 'setup' && isEnvDiscordAdmin(interaction, envServices);
    if (isBootstrapSetup) {
      return false;
    }
    logger?.warn?.('discord_interaction_unconfigured_guild_rejected', {
      actorId: interaction?.user?.id,
      guildId: interaction?.guildId || null,
      interactionType: interaction?.commandName || interaction?.customId || 'unknown'
    });
    const reply = {
      content: 'This manager has not configured an allowed Discord server yet. Only the configured Admin can run /admin setup.',
      allowedMentions: { parse: [] },
      ephemeral: true
    };
    await interaction?.reply?.(reply)?.catch?.(() => {});
    return true;
  }

  if (interaction?.guildId === allowedGuildId) {
    return false;
  }

  logger?.warn?.('discord_interaction_outside_allowed_guild', {
    actorId: interaction?.user?.id,
    guildId: interaction?.guildId || null,
    allowedGuildId,
    interactionType: interaction?.commandName || interaction?.customId || 'unknown'
  });
  const reply = {
    content: 'This manager is available only in its configured Discord server.',
    allowedMentions: { parse: [] },
    ephemeral: true
  };
  await interaction?.reply?.(reply)?.catch?.(() => {});
  return true;
}

function attachInteractionHandler(client, { config, services, logger }) {
  client.on('interactionCreate', async (interaction) => {
    try {
      const supportedInteraction = interaction.isChatInputCommand?.()
        || interaction.isButton?.()
        || interaction.isStringSelectMenu?.()
        || interaction.isModalSubmit?.();
      if (supportedInteraction && await rejectOutsideGuild(interaction, logger, config, services)) return;

      if (interaction.isChatInputCommand()) {
        const command = commandMap.get(interaction.commandName);
        if (!command) return;

        // Commands that open modals (e.g. /login, /admin password without inline option) MUST NOT be deferred!
        const shouldSkip = Boolean(command.skipDefer)
          || (typeof command.shouldSkipDefer === 'function' && command.shouldSkipDefer(interaction));
        if (shouldSkip) {
          const message = await command.execute(interaction, services);
          if (message && typeof message.toJSON !== 'function' && !interaction.modal && !interaction.replied && !interaction.deferred) {
            await safeEditReply(interaction, { ...commandReply(message), allowedMentions: { parse: [] }, ephemeral: true });
          }
          return;
        }

        // SLA Guard < 1200ms: Defer immediately BEFORE slow DB/role lookups (DISCORD-10)
        const isEphemeral = command.ephemeral !== false;
        const acked = await safeDeferReply(interaction, { ephemeral: isEphemeral });
        if (!acked) return;

        // RBAC Role Gate: /login, /logout, /help and community points commands do not require Web role linkage (DISCORD-12).
        const PUBLIC_SERVER_COMMANDS = new Set(['login', 'logout', 'help', 'diemdanh', 'diem', 'bxh', 'tinnhan']);
        if (!PUBLIC_SERVER_COMMANDS.has(interaction.commandName)) {
          const hasRole = await hasAuthorizedRole(interaction, services);
          if (!hasRole) {
            const { ActionRowBuilder, ButtonStyle } = require('discord.js');
            const { embed, button } = require('../panels/renderer');
            const uid = String(interaction.user?.id || '').trim();
            const components = uid
              ? [new ActionRowBuilder().addComponents(button('Đăng nhập ngay', `login:prompt:${uid}`, ButtonStyle.Primary, false, '🔐'))]
              : [];
            return safeEditReply(interaction, {
              embeds: [
                embed(
                  '⛔ BẠN CHƯA CÓ ROLE SỬ DỤNG BOT',
                  'Bạn chưa có Role thành viên hoặc chưa đăng nhập tài khoản Web Manager.\n\n' +
                  '👉 Bấm nút **Đăng nhập ngay** bên dưới (hoặc dùng lệnh `/login`) để liên kết tài khoản và nhận Role tự động.',
                  0xef4444
                )
              ],
              components,
              allowedMentions: { parse: [] }
            });
          }
        }

        // Admin command authorization check (strictly single Discord User ID from Render ENV)
        if (['admin', 'wispbyte', 'check', 'kbot', 'diemadmin'].includes(interaction.commandName)) {
          const allowed = isUserAdmin(interaction, services);
          if (!allowed) {
            return safeEditReply(interaction, {
              content: '⛔ Bạn không có quyền truy cập lệnh Quản trị viên (chỉ ID Discord Admin duy nhất trong ENV Render mới được phép sử dụng).',
              allowedMentions: { parse: [] }
            });
          }
        }

        const message = await command.execute(interaction, services);
        if (message) {
          await safeEditReply(interaction, { ...commandReply(message), allowedMentions: { parse: [] } });
        }
        return;
      }

      if (interaction.isButton() || interaction.isStringSelectMenu() || interaction.isModalSubmit()) {
        const panelServices = services?.config?.discordGuildId
          ? services
          : { ...(services || {}), config: { ...(config || {}), ...(services?.config || {}), discordGuildId: services?.config?.discordGuildId || config?.discordGuildId || '' } };
        await handlePanelInteraction(interaction, panelServices);
      }
    } catch (error) {
      logger.warn('discord_interaction_failed', {
        command: interaction.commandName || interaction.customId || 'component',
        actorId: interaction.user?.id,
        message: error.message
      });
      if (services.adminNotifier) {
        Promise.resolve(services.adminNotifier.sendAlert({
          source: 'Discord Interaction',
          event: interaction.commandName || interaction.customId || 'discord_interaction_error',
          message: error.message || 'Discord interaction failed',
          error,
          level: 'warn',
          details: {
            command: interaction.commandName || interaction.customId || 'component',
            user: `<@${interaction.user?.id}> (\`${interaction.user?.id}\`)`,
            error: error.message
          }
        })).catch(() => {});
      }
      try {
        await safeEditReply(interaction, {
          content: '❌ Đã có lỗi xảy ra khi thực hiện yêu cầu. Vui lòng thử lại sau hoặc liên hệ Admin.',
          allowedMentions: { parse: [] },
          ephemeral: true
        });
      } catch (_) {}
    }
  });
}

module.exports = {
  attachInteractionHandler,
  safeDeferReply,
  isIgnorableDiscordError,
  getConfiguredAdminUserId,
  isEnvDiscordAdmin,
  isSuperAdmin,
  isUserAdmin,
  hasAuthorizedRole,
  rejectOutsideGuild,
  getEffectiveAllowedGuildId,
  requiredRole: () => 'user',
  roleAllows: () => true
};
