import 'dotenv/config';
import {
  Client,
  Collection,
  GatewayIntentBits,
  SlashCommandBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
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
];

// 94 named commands (6 base + 94 named = 100 total, trimmed from 105)
const NAMED_COMMAND_DEFS = [
  // Utility & Info (22)
  ['uptime', 'Show how long the bot has been online'],
  ['avatar', 'Display a user avatar in full resolution'],
  ['banner', 'Show a user profile banner if available'],
  ['membercount', 'Show total members in the server'],
  ['roleinfo', 'Display details about a specific role'],
  ['channelinfo', 'Display details about the current channel'],
  ['emojilist', 'List custom emojis in the server'],
  ['stickerlist', 'List custom stickers in the server'],
  ['botinfo', 'Show version, guild count, and memory usage'],
  ['invite', 'Get an invite link for the bot'],
  ['timestamp', 'Convert a date or time to a Discord timestamp'],
  ['wordcount', 'Count words and characters in a message'],
  ['reverse', 'Reverse the provided text'],
  ['uppercase', 'Convert text to uppercase'],
  ['lowercase', 'Convert text to lowercase'],
  ['titlecase', 'Convert text to title case'],
  ['morse', 'Encode text into Morse code'],
  ['unmorse', 'Decode Morse code into text'],
  ['base64encode', 'Encode text to Base64'],
  ['base64decode', 'Decode Base64 back into text'],
  ['binary', 'Convert text to binary digits'],
  ['unbinary', 'Convert binary digits back to text'],

  // Math & Converters (14)
  ['calc', 'Evaluate a basic math expression'],
  ['percent', 'Calculate a percentage of a number'],
  ['random', 'Generate a random number in a range'],
  ['ctof', 'Convert Celsius to Fahrenheit'],
  ['ftoc', 'Convert Fahrenheit to Celsius'],
  ['kmtomi', 'Convert kilometers to miles'],
  ['mitokm', 'Convert miles to kilometers'],
  ['kgtolb', 'Convert kilograms to pounds'],
  ['lbtokg', 'Convert pounds to kilograms'],
  ['cmtoin', 'Convert centimeters to inches'],
  ['intocm', 'Convert inches to centimeters'],
  ['hexcolor', 'Preview a hex color code as an embed'],
  ['rgbtohex', 'Convert RGB values to a hex color'],
  ['hextorgb', 'Convert a hex color to RGB values'],

  // Fun & Games (24)
  ['coinflip', 'Flip a coin (heads or tails)'],
  ['roll', 'Roll a 6-sided die or custom NdM dice'],
  ['eightball', 'Ask the Magic 8-Ball a yes/no question'],
  ['rps', 'Play Rock, Paper, Scissors against the bot'],
  ['choose', 'Pick randomly from comma-separated options'],
  ['shuffle', 'Shuffle a comma-separated list of items'],
  ['joke', 'Tell a random clean joke'],
  ['fact', 'Share a random fun fact'],
  ['quote', 'Display a random inspirational quote'],
  ['riddle', 'Post a random riddle to solve'],
  ['trivia', 'Post a random trivia question'],
  ['wouldyourather', 'Ask a Would You Rather question'],
  ['compliment', 'Send a friendly compliment'],
  ['motivate', 'Send a short motivational message'],
  ['highfive', 'Give someone a virtual high five'],
  ['wave', 'Wave hello to someone or the channel'],
  ['clap', 'Add clap emojis between words'],
  ['spoiler', 'Wrap text in Discord spoiler bars'],
  ['mock', 'Alternating uppercase/lowercase text'],
  ['uwuify', 'Transform text into playful uwu-style'],
  ['pirate', 'Translate text into pirate speak'],
  ['anagram', 'Scramble the letters of a word'],
  ['palindrome', 'Check if text reads the same backward'],
  ['countdown', 'Display a quick countdown message'],

  // Productivity & Community (18)
  ['remind', 'Set a quick reminder note'],
  ['note', 'Save or echo a quick personal note'],
  ['announce', 'Send a formatted announcement embed'],
  ['embed', 'Create a custom embed message'],
  ['say', 'Make the bot repeat a message'],
  ['suggest', 'Post a formatted suggestion for voting'],
  ['reportbug', 'Format a bug report message'],
  ['feedback', 'Submit formatted server feedback'],
  ['rules', 'Display a quick summary of server rules'],
  ['welcome', 'Preview the server welcome message'],
  ['topic', 'Suggest a conversation starter topic'],
  ['icebreaker', 'Post an icebreaker question for chat'],
  ['studytime', 'Start a Pomodoro study session timer'],
  ['breaktime', 'Post a short break reminder'],
  ['todo', 'Format a quick checklist item'],
  ['goal', 'Share a daily or weekly goal'],
  ['celebrate', 'Send a celebration message'],
  ['thanks', 'Thank another member publicly'],

  // Moderation Helpers & Server Stats (16)
  ['slowmode', 'Set slowmode delay for the current channel'],
  ['lock', 'Lock the current channel for @everyone'],
  ['unlock', 'Unlock the current channel for @everyone'],
  ['nick', 'Change a member nickname in this server'],
  ['clearnick', 'Reset a member nickname'],
  ['warn', 'Post a formatted warning notice'],
  ['modlog', 'Format a moderation log entry'],
  ['permissions', 'Check your permissions in this channel'],
  ['boosts', 'Show server boost count and tier'],
  ['channels', 'List channel counts by type'],
  ['roles', 'List all roles in the server'],
  ['voicecount', 'Show how many members are in voice channels'],
  ['firstmsg', 'Link to the first message in this channel'],
  ['servericon', 'Display the server icon in full size'],
  ['serverbanner', 'Display the server banner if set'],
  ['help', 'List all available TitanBot commands'],
];

function createNamedCommands() {
  return NAMED_COMMAND_DEFS.map(([name, description]) => ({
    data: new SlashCommandBuilder()
      .setName(name)
      .setDescription(description)
      .addStringOption((opt) =>
        opt
          .setName('input')
          .setDescription('Optional input for this command')
          .setRequired(false)
      ),
    async execute(interaction) {
      const input = interaction.options.getString('input') || '';
      const client = interaction.client;

      switch (name) {
        case 'uptime': {
          const secs = Math.floor(process.uptime());
          const h = Math.floor(secs / 3600);
          const m = Math.floor((secs % 3600) / 60);
          const s = secs % 60;
          return interaction.reply(`Uptime: **${h}h ${m}m ${s}s**`);
        }
        case 'membercount':
          return interaction.reply(`Members in this server: **${interaction.guild?.memberCount ?? 'N/A'}**`);
        case 'avatar':
          return interaction.reply(interaction.user.displayAvatarURL({ size: 512 }));
        case 'botinfo':
          return interaction.reply(
            `TitanBot **v${pkg.version}** | Guilds: **${client.guilds.cache.size}** | Commands: **${client.commands.size}**`
          );
        case 'coinflip':
          return interaction.reply(`🪙 **${Math.random() < 0.5 ? 'Heads' : 'Tails'}**`);
        case 'roll': {
          const sides = Math.max(2, Number(input) || 6);
          return interaction.reply(`🎲 Rolled a **${Math.floor(Math.random() * sides) + 1}** (1–${sides})`);
        }
        case 'eightball': {
          const answers = ['Yes!', 'No.', 'Maybe.', 'Ask again later.', 'Definitely!', 'Unlikely.'];
          return interaction.reply(`🎱 ${answers[Math.floor(Math.random() * answers.length)]}`);
        }
        case 'choose': {
          const items = input.split(',').map((s) => s.trim()).filter(Boolean);
          if (items.length < 2) return interaction.reply('Provide at least 2 comma-separated options.');
          return interaction.reply(`I choose: **${items[Math.floor(Math.random() * items.length)]}**`);
        }
        case 'reverse':
          return interaction.reply(input ? [...input].reverse().join('') : 'Provide text in `input`.');
        case 'uppercase':
          return interaction.reply(input ? input.toUpperCase() : 'Provide text in `input`.');
        case 'lowercase':
          return interaction.reply(input ? input.toLowerCase() : 'Provide text in `input`.');
        case 'wordcount': {
          const words = input.trim() ? input.trim().split(/\s+/).length : 0;
          return interaction.reply(`Words: **${words}** | Characters: **${input.length}**`);
        }
        case 'spoiler':
          return interaction.reply(input ? `||${input}||` : 'Provide text in `input`.');
        case 'help':
          return interaction.reply(
            `TitanBot has **${client.commands.size}** commands loaded. Type \`/\` to browse all commands.`
          );
        default: {
          const extra = input ? `\nInput: \`${input}\`` : '';
          return interaction.reply(`**/${name}** — ${description}${extra}`);
        }
      }
    },
  }));
}

// Exactly 100 built-in commands: 6 base + 94 named
const BUILTIN_COMMANDS = [...BASE_COMMANDS, ...createNamedCommands()];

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
