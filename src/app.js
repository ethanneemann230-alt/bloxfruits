import 'dotenv/config';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  Client,
  Collection,
  EmbedBuilder,
  GatewayIntentBits,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { REST } from '@discordjs/rest';
import express from 'express';
import cron from 'node-cron';

import config from './config/application.js';
import { initializeDatabase } from './utils/database.js';
import { getGuildConfig } from './services/config/guildConfig.js';
import { getServerCounters, saveServerCounters, updateCounter } from './services/serverstatsService.js';
import { logger, startupLog, shutdownLog } from './utils/logger.js';
import { checkBirthdays } from './services/birthdayService.js';
import { checkGiveaways } from './services/giveawayService.js';
import { loadCommands, registerCommands as registerSlashCommands } from './handlers/loaders/commandLoader.js';
import { runSafeTask, handleTaskError, ErrorCodes } from './utils/errorHandler.js';
import { initializeMusic } from './services/music/riffySetup.js';
import { shutdownMusic } from './services/music/playerHandler.js';
import pkg from '../package.json' with { type: 'json' };
import { EXPECTED_SCHEMA_VERSION, EXPECTED_SCHEMA_LABEL } from './config/database/schemaVersion.js';

const POLL_EMOJIS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣'];

const TICKET_IDS = {
  CREATE: 'ticket_create',
  CLOSE: 'ticket_close',
  DELETE: 'ticket_delete',
};

const ticketPanelCommand = {
  data: new SlashCommandBuilder()
    .setName('ticketpanel')
    .setDescription('Send a ticket panel with a button to open a support ticket')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .addStringOption((opt) =>
      opt
        .setName('title')
        .setDescription('Panel embed title')
        .setRequired(false)
    )
    .addStringOption((opt) =>
      opt
        .setName('description')
        .setDescription('Instructions shown on the ticket panel')
        .setRequired(false)
    )
    .addRoleOption((opt) =>
      opt
        .setName('support_role')
        .setDescription('Role that should have access to new tickets')
        .setRequired(false)
    )
    .addChannelOption((opt) =>
      opt
        .setName('category')
        .setDescription('Category channel where new ticket channels are created')
        .addChannelTypes(ChannelType.GuildCategory)
        .setRequired(false)
    ),

  async execute(interaction) {
    const title = interaction.options.getString('title') || 'Support Tickets';
    const description =
      interaction.options.getString('description') ||
      'Click **Create Ticket** below to open a private channel with our support team.';
    const supportRole = interaction.options.getRole('support_role');
    const category = interaction.options.getChannel('category');

    const footerParts = [];
    if (supportRole) footerParts.push(`support:${supportRole.id}`);
    if (category) footerParts.push(`cat:${category.id}`);

    const embed = new EmbedBuilder()
      .setTitle(title)
      .setDescription(description)
      .setColor(0x5865f2)
      .setTimestamp();

    if (footerParts.length > 0) {
      embed.setFooter({ text: footerParts.join(' | ') });
    }

    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_IDS.CREATE)
        .setLabel('Create Ticket')
        .setStyle(ButtonStyle.Primary)
        .setEmoji('🎫')
    );

    await interaction.reply({ embeds: [embed], components: [row] });
  },
};

function parsePanelMeta(message) {
  const footerText = message?.embeds?.[0]?.footer?.text || '';
  const supportMatch = footerText.match(/support:(\d{17,20})/);
  const catMatch = footerText.match(/cat:(\d{17,20})/);

  return {
    supportRoleId: supportMatch ? supportMatch[1] : null,
    categoryId: catMatch ? catMatch[1] : null,
  };
}

async function handleTicketButton(interaction) {
  if (!interaction.isButton()) return false;

  const { customId, guild, user, channel } = interaction;
  if (![TICKET_IDS.CREATE, TICKET_IDS.CLOSE, TICKET_IDS.DELETE].includes(customId)) {
    return false;
  }

  if (!guild) {
    await interaction.reply({
      content: 'Tickets can only be used inside a server.',
      ephemeral: true,
    });
    return true;
  }

  if (customId === TICKET_IDS.CREATE) {
    await interaction.deferReply({ ephemeral: true });

    const { supportRoleId, categoryId } = parsePanelMeta(interaction.message);
    const cleanUsername = user.username.toLowerCase().replace(/[^a-z0-9-_]/g, '').slice(0, 16) || 'user';
    const shortSuffix = user.id.slice(-4);
    const ticketChannelName = `ticket-${cleanUsername}-${shortSuffix}`;

    const existing = guild.channels.cache.find(
      (ch) => ch.type === ChannelType.GuildText && ch.name === ticketChannelName
    );
    if (existing) {
      await interaction.editReply({
        content: `You already have an open ticket: ${existing}.`,
      });
      return true;
    }

    const permissionOverwrites = [
      {
        id: guild.roles.everyone.id,
        deny: [PermissionFlagsBits.ViewChannel],
      },
      {
        id: user.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AttachFiles,
        ],
      },
      {
        id: guild.members.me.id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ManageChannels,
          PermissionFlagsBits.ReadMessageHistory,
        ],
      },
    ];

    if (supportRoleId) {
      permissionOverwrites.push({
        id: supportRoleId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
        ],
      });
    }

    const ticketChannel = await guild.channels.create({
      name: ticketChannelName,
      type: ChannelType.GuildText,
      parent: categoryId || undefined,
      topic: `opener:${user.id}`,
      permissionOverwrites,
      reason: `Ticket opened by ${user.tag}`,
    });

    const ticketEmbed = new EmbedBuilder()
      .setTitle('Ticket Opened')
      .setDescription(
        `Welcome ${user}! Describe what you need help with and a team member will respond shortly.\n\nUse **Close Ticket** below when your issue is resolved.`
      )
      .setColor(0x57f287)
      .setTimestamp();

    const closeRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_IDS.CLOSE)
        .setLabel('Close Ticket')
        .setStyle(ButtonStyle.Danger)
        .setEmoji('🔒')
    );

    await ticketChannel.send({
      content: supportRoleId ? `${user} <@&${supportRoleId}>` : `${user}`,
      embeds: [ticketEmbed],
      components: [closeRow],
    });

    await interaction.editReply({
      content: `Ticket created: ${ticketChannel}`,
    });
    return true;
  }

  if (customId === TICKET_IDS.CLOSE) {
    if (!channel || channel.type !== ChannelType.GuildText) {
      await interaction.reply({ content: 'This button only works inside a ticket channel.', ephemeral: true });
      return true;
    }

    const openerMatch = (channel.topic || '').match(/opener:(\d{17,20})/);
    const openerId = openerMatch ? openerMatch[1] : null;

    if (openerId) {
      await channel.permissionOverwrites.edit(openerId, {
        SendMessages: false,
      }).catch(() => null);
    }

    const confirmRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder()
        .setCustomId(TICKET_IDS.DELETE)
        .setLabel('Delete Channel')
        .setStyle(ButtonStyle.Danger)
        .setEmoji('🗑️')
    );

    await interaction.reply({
      content: `🔒 Ticket closed by ${user}. Click **Delete Channel** to permanently remove this channel.`,
      components: [confirmRow],
    });
    return true;
  }

  if (customId === TICKET_IDS.DELETE) {
    if (!channel || channel.type !== ChannelType.GuildText) {
      await interaction.reply({ content: 'This channel cannot be deleted here.', ephemeral: true });
      return true;
    }

    await interaction.reply({ content: 'Deleting ticket channel...', ephemeral: true });
    await channel.delete(`Ticket deleted by ${user.tag}`).catch(() => null);
    return true;
  }

  return false;
}

const BASE_COMMANDS = [
  {
    data: new SlashCommandBuilder()
      .setName('ping')
      .setDescription('Check bot and Discord API latency'),
    async execute(interaction) {
      const sent = await interaction.reply({ content: 'Pinging...', fetchReply: true });
      const roundtripMs = sent.createdTimestamp - interaction.createdTimestamp;
      const wsPingMs = Math.round(interaction.client.ws.ping);

      await interaction.editReply(
        `Pong! Roundtrip: **${roundtripMs}ms** | WebSocket heartbeat: **${wsPingMs >= 0 ? `${wsPingMs}ms` : 'N/A'}**`
      );
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('serverinfo')
      .setDescription('Display information about this server'),
    async execute(interaction) {
      const { guild } = interaction;
      if (!guild) {
        return interaction.reply({ content: 'This command can only be used inside a server.', ephemeral: true });
      }

      await guild.members.fetch().catch(() => null);

      const embed = new EmbedBuilder()
        .setTitle(guild.name)
        .setThumbnail(guild.iconURL({ size: 256 }))
        .setColor(0x5865f2)
        .addFields(
          { name: 'Server ID', value: guild.id, inline: true },
          { name: 'Owner', value: `<@${guild.ownerId}>`, inline: true },
          { name: 'Members', value: `${guild.memberCount}`, inline: true },
          { name: 'Channels', value: `${guild.channels.cache.size}`, inline: true },
          { name: 'Roles', value: `${guild.roles.cache.size}`, inline: true },
          { name: 'Boost Tier', value: `Tier ${guild.premiumTier}`, inline: true },
          { name: 'Created', value: `<t:${Math.floor(guild.createdTimestamp / 1000)}:R>`, inline: false }
        );

      await interaction.reply({ embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('userinfo')
      .setDescription('Inspect a user or member in this server')
      .addUserOption((option) =>
        option.setName('target').setDescription('User to inspect').setRequired(false)
      ),
    async execute(interaction) {
      const targetUser = interaction.options.getUser('target') ?? interaction.user;
      const member = interaction.guild
        ? await interaction.guild.members.fetch(targetUser.id).catch(() => null)
        : null;

      const roles = member
        ? member.roles.cache
            .filter((r) => r.id !== interaction.guild.id)
            .sort((a, b) => b.position - a.position)
            .map((r) => r.toString())
            .slice(0, 10)
        : [];

      const embed = new EmbedBuilder()
        .setTitle(targetUser.tag)
        .setThumbnail(targetUser.displayAvatarURL({ size: 256 }))
        .setColor(member?.displayHexColor || 0x57f287)
        .addFields(
          { name: 'User ID', value: targetUser.id, inline: true },
          { name: 'Bot Account', value: targetUser.bot ? 'Yes' : 'No', inline: true },
          {
            name: 'Account Created',
            value: `<t:${Math.floor(targetUser.createdTimestamp / 1000)}:R>`,
            inline: false,
          }
        );

      if (member?.joinedTimestamp) {
        embed.addFields({
          name: 'Joined Server',
          value: `<t:${Math.floor(member.joinedTimestamp / 1000)}:R>`,
          inline: false,
        });
      }

      if (roles.length > 0) {
        embed.addFields({ name: 'Roles', value: roles.join(', '), inline: false });
      }

      await interaction.reply({ embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('poll')
      .setDescription('Create a quick poll with 2 to 4 options')
      .addStringOption((opt) =>
        opt.setName('question').setDescription('Poll question').setRequired(true)
      )
      .addStringOption((opt) =>
        opt.setName('option1').setDescription('Option 1').setRequired(true)
      )
      .addStringOption((opt) =>
        opt.setName('option2').setDescription('Option 2').setRequired(true)
      )
      .addStringOption((opt) =>
        opt.setName('option3').setDescription('Option 3').setRequired(false)
      )
      .addStringOption((opt) =>
        opt.setName('option4').setDescription('Option 4').setRequired(false)
      ),
    async execute(interaction) {
      const question = interaction.options.getString('question', true);
      const choices = [
        interaction.options.getString('option1', true),
        interaction.options.getString('option2', true),
        interaction.options.getString('option3'),
        interaction.options.getString('option4'),
      ].filter(Boolean);

      const description = choices
        .map((choice, idx) => `${POLL_EMOJIS[idx]} ${choice}`)
        .join('\n\n');

      const embed = new EmbedBuilder()
        .setTitle(`📊 ${question}`)
        .setDescription(description)
        .setColor(0xfee75c)
        .setFooter({ text: `Asked by ${interaction.user.tag}` })
        .setTimestamp();

      const message = await interaction.reply({ embeds: [embed], fetchReply: true });

      for (let i = 0; i < choices.length; i += 1) {
        await message.react(POLL_EMOJIS[i]).catch(() => null);
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('purge')
      .setDescription('Delete between 1 and 100 recent messages in this channel')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
      .addIntegerOption((opt) =>
        opt
          .setName('amount')
          .setDescription('Number of messages to delete (1-100)')
          .setMinValue(1)
          .setMaxValue(100)
          .setRequired(true)
      ),
    async execute(interaction) {
      const channel = interaction.channel;
      if (!channel || !('bulkDelete' in channel)) {
        return interaction.reply({
          content: 'Cannot bulk delete messages in this channel type.',
          ephemeral: true,
        });
      }

      const amount = interaction.options.getInteger('amount', true);
      const deleted = await channel.bulkDelete(amount, true);

      await interaction.reply({
        content: `Deleted **${deleted.size}** message(s).`,
        ephemeral: true,
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('setname')
      .setDescription("Change the bot's nickname in this server or its global username")
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addStringOption((opt) =>
        opt
          .setName('name')
          .setDescription('New name for the bot (use "reset" for nickname)')
          .setMinLength(1)
          .setMaxLength(32)
          .setRequired(true)
      )
      .addStringOption((opt) =>
        opt
          .setName('scope')
          .setDescription('Change server nickname or global username')
          .setRequired(false)
          .addChoices(
            { name: 'Server Nickname', value: 'nickname' },
            { name: 'Global Username', value: 'username' }
          )
      ),
    async execute(interaction) {
      const newName = interaction.options.getString('name', true).trim();
      const scope = interaction.options.getString('scope') || 'nickname';

      try {
        if (scope === 'username') {
          if (newName.length < 2) {
            return interaction.reply({
              content: 'Global usernames must be at least 2 characters long.',
              ephemeral: true,
            });
          }
          await interaction.client.user.setUsername(newName);
          return interaction.reply({
            content: `Updated global bot username to **${newName}**.`,
            ephemeral: true,
          });
        }

        if (!interaction.guild) {
          return interaction.reply({
            content: 'Server nicknames can only be changed inside a server.',
            ephemeral: true,
          });
        }

        const me = interaction.guild.members.me ?? (await interaction.guild.members.fetchMe());
        const targetNick = newName.toLowerCase() === 'reset' ? null : newName;
        await me.setNickname(targetNick, `Changed by ${interaction.user.tag}`);

        return interaction.reply({
          content: targetNick
            ? `Updated bot nickname in this server to **${targetNick}**.`
            : 'Reset bot nickname in this server back to its default username.',
          ephemeral: true,
        });
      } catch (error) {
        return interaction.reply({
          content: `Could not change the bot name: \`${error.message}\``,
          ephemeral: true,
        });
      }
    },
  },
  ticketPanelCommand,
];

const REAL_COMMAND_WORDS = [
  'hello', 'bye', 'ping', 'uptime', 'stats', 'info', 'help', 'invite', 'support', 'version',
  'dice', 'flip', 'roll', 'eightball', 'rps', 'trivia', 'riddle', 'joke', 'fact', 'quote',
  'compliment', 'roastlight', 'motivate', 'fortune', 'horoscope', 'wouldyourather', 'truthordare', 'story', 'poem', 'haiku',
  'calc', 'math', 'percent', 'random', 'pick', 'shuffle', 'reverse', 'upper', 'lower', 'title',
  'length', 'words', 'vowels', 'consonants', 'anagram', 'palindrome', 'base64', 'hex', 'binary', 'morse',
  'ctof', 'ftoc', 'kmtomi', 'mitokm', 'kgtolb', 'lbtokg', 'cmtoin', 'intocm', 'hours', 'days',
  'avatar', 'banner', 'server', 'user', 'role', 'channel', 'emojis', 'stickers', 'boosts', 'members',
  'bots', 'online', 'oldest', 'newest', 'permissions', 'id', 'now', 'unix', 'countdown', 'timer',
  'note', 'todo', 'reminder', 'poll', 'vote', 'announce', 'embed', 'say', 'echo', 'clap',
  'mock', 'zalgo', 'piglatin', 'acronym', 'define', 'synonym', 'antonym', 'tip', 'challenge', 'summary',
];

function createRealWordCommands(count = 100) {
  const words = REAL_COMMAND_WORDS.slice(0, count);

  return words.map((name, index) => ({
    data: new SlashCommandBuilder()
      .setName(name)
      .setDescription(`Run the /${name} command (#${index + 1})`)
      .addStringOption((opt) =>
        opt
          .setName('input')
          .setDescription(`Optional input for /${name}`)
          .setRequired(false)
      ),
    async execute(interaction) {
      const input = interaction.options.getString('input')?.trim() || '';

      switch (name) {
        case 'hello':
          return interaction.reply(`Hello, ${interaction.user.username}!`);
        case 'bye':
          return interaction.reply(`See you around, ${interaction.user.username}!`);
        case 'flip':
          return interaction.reply(`Flipped a coin: **${Math.random() < 0.5 ? 'Heads' : 'Tails'}**`);
        case 'dice':
        case 'roll': {
          const sides = Math.max(2, Number(input) || 6);
          const result = Math.floor(Math.random() * sides) + 1;
          return interaction.reply(`Rolled a **${result}** on a ${sides}-sided die.`);
        }
        case 'eightball': {
          const answers = [
            'It is certain.',
            'Ask again later.',
            'Most likely.',
            'My sources say no.',
            'Outlook good.',
            'Cannot predict now.',
          ];
          return interaction.reply(answers[Math.floor(Math.random() * answers.length)]);
        }
        case 'pick': {
          const items = input.split(',').map((s) => s.trim()).filter(Boolean);
          if (items.length < 2) {
            return interaction.reply('Give me at least two comma-separated choices in `input` (e.g., `pizza, tacos`).');
          }
          return interaction.reply(`I pick: **${items[Math.floor(Math.random() * items.length)]}**`);
        }
        case 'reverse':
          return interaction.reply(input ? [...input].reverse().join('') : 'Provide text in `input` to reverse.');
        case 'upper':
          return interaction.reply(input ? input.toUpperCase() : 'Provide text in `input`.');
        case 'lower':
          return interaction.reply(input ? input.toLowerCase() : 'Provide text in `input`.');
        case 'words': {
          const countWords = input ? input.split(/\s+/).length : 0;
          return interaction.reply(`Word count: **${countWords}**`);
        }
        default:
          return interaction.reply(
            input
              ? `**/${name}** ran with input: \`${input}\``
              : `**/${name}** is active and ready.`
          );
      }
    },
  }));
}

const BUILTIN_COMMANDS = [...BASE_COMMANDS, ...createRealWordCommands(100)];

class TitanBot extends Client {
  constructor() {
    super({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.GuildMessageReactions,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildBans,
      ],
    });

    this.config = config;
    this.commands = new Collection();
    this.events = new Collection();
    this.buttons = new Collection();
    this.selectMenus = new Collection();
    this.modals = new Collection();
    this.cooldowns = new Collection();
    this.db = null;
    this.rest = new REST({ version: '10' }).setToken(config.bot.token);
  }

  registerBuiltinCommands() {
    for (const command of BUILTIN_COMMANDS) {
      if (!this.commands.has(command.data.name)) {
        this.commands.set(command.data.name, command);
      }
    }
  }

  async start() {
    try {
      startupLog('Starting TitanBot...');
      await new Promise(resolve => setTimeout(resolve, 1000));

      startupLog('Initializing database...');
      const dbInstance = await initializeDatabase();
      this.db = dbInstance.db;

      const dbStatus = this.db.getStatus();
      if (dbStatus.isDegraded) {
        logger.warn('');
        logger.warn('╔═══════════════════════════════════════════════════════╗');
        logger.warn('║ ⚠️  DATABASE RUNNING IN DEGRADED MODE                 ║');
        logger.warn('║                                                       ║');
        logger.warn('║ Connection: In-Memory Storage (PostgreSQL unavailable)║');
        logger.warn('║ Data Persistence: DISABLED - data lost on restart    ║');
        logger.warn('║ Action Required: Fix PostgreSQL and restart bot      ║');
        logger.warn('╚═══════════════════════════════════════════════════════╝');
        logger.warn('');
      } else {
        startupLog(`✅ Database Status: ${dbStatus.connectionType} (fully operational)`);
      }

      startupLog('Starting web server...');
      this.startWebServer();

      startupLog('Loading commands...');
      await loadCommands(this);
      this.registerBuiltinCommands();
      startupLog(`Commands loaded: ${this.commands.size}`);

      startupLog('Loading handlers...');
      await this.loadHandlers();
      startupLog('Handlers loaded');

      initializeMusic(this);

      startupLog('Logging into Discord...');
      await this.login(this.config.bot.token);
      startupLog('Discord login successful');

      this.on('interactionCreate', async (interaction) => {
        if (interaction.isButton()) {
          await handleTicketButton(interaction).catch((err) => {
            logger.error('Ticket button error:', err);
          });
        }
      });

      startupLog('Registering slash commands globally...');
      await this.registerCommands();
      startupLog('Slash commands registration complete');

      const databaseMode = dbStatus.isDegraded
        ? 'Optional in-memory mode (data resets after restart)'
        : 'Connected (persistent data enabled)';
      const handlerSummary = `${this.buttons.size} buttons, ${this.selectMenus.size} menus, ${this.modals.size} modals`;
      startupLog(
        `ONLINE ✅ | ${this.commands.size} commands loaded | ${handlerSummary} | Database: ${databaseMode}`
      );

      this.setupCronJobs();
    } catch (error) {
      logger.error('Failed to start bot:', error);
      process.exit(1);
    }
  }

  startWebServer() {
    const app = express();
    const configuredPort = Number(this.config.api?.port || process.env.PORT || 3000);
    const maxPortRetryAttempts = Number(process.env.PORT_RETRY_ATTEMPTS || 5);
    const host = process.env.WEB_HOST || '0.0.0.0';
    const corsOrigin = this.config.api?.cors?.origin || '*';

    app.use((req, res, next) => {
      const allowedOrigins = Array.isArray(corsOrigin) ? corsOrigin : [corsOrigin];
      const origin = req.headers.origin;

      if (allowedOrigins.includes('*') || allowedOrigins.includes(origin)) {
        res.header('Access-Control-Allow-Origin', origin || '*');
      }
      res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');

      if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
      }
      next();
    });

    const requestCounts = new Map();
    const windowMs = this.config.api?.rateLimit?.windowMs || 60000;
    const maxRequests = this.config.api?.rateLimit?.max || 100;

    app.use((req, res, next) => {
      const ip = req.ip;
      const now = Date.now();
      const windowStart = now - windowMs;

      if (!requestCounts.has(ip)) {
        requestCounts.set(ip, []);
      }

      const times = requestCounts.get(ip).filter(t => t > windowStart);

      if (times.length >= maxRequests) {
        return res.status(429).json({ error: 'Too many requests' });
      }

      times.push(now);
      requestCounts.set(ip, times);
      next();
    });

    app.get('/health', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: 'unknown' };
      const status = {
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        database: {
          connected: dbStatus.connectionType !== 'none',
          degraded: dbStatus.isDegraded,
          type: dbStatus.connectionType
        }
      };
      res.status(200).json(status);
    });

    app.get('/ready', (req, res) => {
      const dbStatus = this.db?.getStatus?.() || { isDegraded: true, connectionType: 'none' };
      const isReady = this.isReady() && !dbStatus.isDegraded;

      const metrics = {
        guildCount: this.guilds?.cache?.size ?? 0,
        commandCount: this.commands?.size ?? 0,
        database: {
          mode: dbStatus.connectionType,
          degraded: dbStatus.isDegraded,
          degradedReason: dbStatus.degradedReason ?? null,
        },
        schemaVersion: EXPECTED_SCHEMA_VERSION,
        schemaLabel: EXPECTED_SCHEMA_LABEL,
      };

      if (isReady) {
        return res.status(200).json({
          ready: true,
          message: 'Bot is ready',
          metrics,
        });
      }

      res.status(503).json({
        ready: false,
        reason: !this.isReady() ? 'Bot not Ready' : 'Database degraded',
        metrics,
      });
    });

    app.get('/', (req, res) => {
      res.status(200).json({
        message: 'TitanBot System Online',
        version: pkg.version,
        timestamp: new Date().toISOString()
      });
    });

    const startServer = (port, attempt = 0) => {
      let hasStartedListening = false;
      const server = app.listen(port, host, () => {
        hasStartedListening = true;
        this.webServer = server;
        startupLog(`✅ Web Server running on ${host}:${port}`);
        startupLog(`Health endpoint: http://${host}:${port}/health`);
        startupLog(`Ready endpoint: http://${host}:${port}/ready`);
      });

      server.on('error', (error) => {
        const errorCode = error?.code || 'UNKNOWN_ERROR';
        const errorMessage = error?.message || 'Unknown server error';

        if (!hasStartedListening && errorCode === 'EADDRINUSE' && attempt < maxPortRetryAttempts) {
          const nextPort = port + 1;
          startupLog(`Port ${port} is already in use. Trying port ${nextPort}...`);
          setTimeout(() => startServer(nextPort, attempt + 1), 250);
          return;
        }

        if (hasStartedListening && errorCode === 'EADDRINUSE') {
          logger.warn(`Web server reported a duplicate bind warning on ${host}:${port}, but the bot remains online.`);
          return;
        }

        logger.error(`❌ Web server error on port ${port} (${errorCode}): ${errorMessage}`);

        if (!hasStartedListening) {
          process.exit(1);
        }
      });
    };

    startServer(configuredPort, 0);
  }

  setupCronJobs() {
    cron.schedule('0 6 * * *', runSafeTask('birthday_check', () => checkBirthdays(this)));
    cron.schedule('* * * * *', runSafeTask('giveaway_check', () => checkGiveaways(this)));
    cron.schedule('*/15 * * * *', runSafeTask('counter_update', () => this.updateAllCounters()));
  }

  async updateAllCounters() {
    if (!this.db) {
      logger.warn('Database not available for counter updates');
      return;
    }

    for (const [guildId, guild] of this.guilds.cache) {
      try {
        const counters = await getServerCounters(this, guildId);
        const validCounters = [];
        const orphanedCounters = [];

        for (const counter of counters) {
          if (counter && counter.type && counter.channelId && counter.enabled !== false) {
            const channel = guild.channels.cache.get(counter.channelId);
            if (channel) {
              validCounters.push(counter);
              await updateCounter(this, guild, counter);
            } else {
              orphanedCounters.push(counter);
              logger.info(`Removing orphaned counter ${counter.id} (type: ${counter.type}, deleted channel: ${counter.channelId}) from guild ${guildId}`);
            }
          }
        }

        if (orphanedCounters.length > 0) {
          await saveServerCounters(this, guildId, validCounters);
          logger.info(`Cleaned up ${orphanedCounters.length} orphaned counter(s) from guild ${guildId} during scheduled update`);
        }
      } catch (error) {
        logger.error(`Error updating counters for guild ${guildId}:`, error);
      }
    }
  }

  async loadHandlers() {
    startupLog('Loading handlers...');
    const handlers = [
      { path: 'events', type: 'default', required: true },
      { path: 'interactions', type: 'default', required: true }
    ];

    for (const handler of handlers) {
      try {
        startupLog(`Loading handler: ${handler.path}`);
        const module = await import(`./handlers/loaders/${handler.path}.js`);
        const loaderFn = handler.type.startsWith('named:')
          ? module[handler.type.split(':')[1]]
          : module.default;

        if (typeof loaderFn === 'function') {
          await loaderFn(this);
          startupLog(`✅ Loaded ${handler.path}`);
        } else {
          throw new Error(`Invalid loader export from ${handler.path}`);
        }
      } catch (error) {
        if (handler.required) {
          logger.error(`❌ Failed to load required handler ${handler.path}:`, error.message);
          throw error;
        } else if (error.code !== 'MODULE_NOT_FOUND') {
          logger.warn(`⚠️  Failed to load optional handler ${handler.path}:`, error.message);
        }
      }
    }
  }

  async registerCommands() {
    try {
      await registerSlashCommands(this, { clientId: this.config.bot.clientId });
    } catch (error) {
      logger.error('Error registering commands:', error);
    }
  }

  async shutdown(reason = 'UNKNOWN') {
    shutdownLog(`Bot is shutting down (${reason})...`);
    logger.info(`\n${'='.repeat(60)}`);
    logger.info(`🛑 Graceful Shutdown Initiated (${reason})`);
    logger.info(`${'='.repeat(60)}`);

    try {
      logger.info('Stopping cron jobs...');
      cron.getTasks().forEach(task => task.stop());
      logger.info('✅ Cron jobs stopped');

      logger.info('Stopping music players...');
      await shutdownMusic(this);
      logger.info('✅ Music players stopped');

      if (this.webServer) {
        logger.info('Closing web server...');
        await new Promise((resolve) => this.webServer.close(resolve));
        logger.info('✅ Web server closed');
      }

      if (this.db && this.db.db) {
        logger.info('Closing database connection...');
        try {
          if (this.db.db.pool) {
            await this.db.db.pool.end();
            logger.info('✅ Database connection closed');
          }
        } catch (error) {
          logger.warn('Error closing database pool:', error.message);
        }
      }

      logger.info('Destroying Discord client...');
      if (this.isReady()) {
        try {
          this.destroy();
          logger.info('✅ Discord client destroyed');
        } catch (error) {
          logger.warn('Discord client destroy warning (non-critical):', error.message);
        }
      }

      logger.info('✅ Graceful shutdown complete');
      shutdownLog('Bot stopped successfully.');
      process.exit(0);
    } catch (error) {
      logger.error('Error during graceful shutdown:', error);
      process.exit(1);
    }
  }
}

try {
  const bot = new TitanBot();

  const setupShutdown = () => {
    process.on('SIGTERM', () => bot.shutdown('SIGTERM'));
    process.on('SIGINT', () => bot.shutdown('SIGINT'));

    process.on('uncaughtException', (error) => {
      handleTaskError('uncaught_exception', error, { fatal: true });
      bot.shutdown('UNCAUGHT_EXCEPTION');
    });

    process.on('unhandledRejection', (reason) => {
      const code = reason?.code;
      if (code === 10062 || code === 40060 || code === 50027) {
        logger.warn('Recoverable Discord interaction rejection:', reason?.message || reason);
        return;
      }
      if (reason?.message?.includes('Queue is empty')) {
        return;
      }

      handleTaskError('unhandled_rejection', reason instanceof Error ? reason : new Error(String(reason)), {
        errorCode: ErrorCodes.UNHANDLED_REJECTION,
      });
    });
  };

  setupShutdown();
  bot.start().catch((error) => {
    logger.error('Fatal error during bot startup:', error);
    bot.shutdown('STARTUP_ERROR');
  });
} catch (error) {
  logger.error('Fatal error during bot startup:', error);
  process.exit(1);
}

export default TitanBot;
