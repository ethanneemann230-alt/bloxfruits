import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import pkg from '../package.json' with { type: 'json' };

const POLL_EMOJIS = ['1ï¸âƒ£', '2ï¸âƒ£', '3ï¸âƒ£', '4ï¸âƒ£'];

const TICKET_IDS = {
  CREATE: 'ticket_create',
  CLOSE: 'ticket_close',
  DELETE: 'ticket_delete',
};

/**
 * This file is a command module.
 * Import USEFUL_COMMANDS in your command loader and register
 * handleTicketButton in your interactionCreate handler.
 */

function parsePanelMeta(message) {
  const footerText = message?.embeds?.[0]?.footer?.text || '';
  const supportMatch = footerText.match(/support:(\d{17,20})/);
  const catMatch = footerText.match(/cat:(\d{17,20})/);

  return {
    supportRoleId: supportMatch ? supportMatch[1] : null,
    categoryId: catMatch ? catMatch[1] : null,
  };
}

export const USEFUL_COMMANDS = [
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
      .setName('uptime')
      .setDescription('Show how long the bot has been online'),
    async execute(interaction) {
      const totalSeconds = Math.floor(process.uptime());
      const days = Math.floor(totalSeconds / 86400);
      const hours = Math.floor((totalSeconds % 86400) / 3600);
      const minutes = Math.floor((totalSeconds % 3600) / 60);
      const seconds = totalSeconds % 60;
      await interaction.reply(`Uptime: **${days}d ${hours}h ${minutes}m ${seconds}s**`);
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('botinfo')
      .setDescription('Show bot version, server count, memory, and command count'),
    async execute(interaction) {
      const client = interaction.client;
      const rssMb = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);
      await interaction.reply(
        `TitanBot **v${pkg.version}** | Servers: **${client.guilds.cache.size}** | Commands: **${client.commands?.size ?? 0}** | Memory: **${rssMb} MB**`
      );
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('help')
      .setDescription('List all available commands'),
    async execute(interaction) {
      const commandList = [...(interaction.client.commands?.keys() ?? [])]
        .sort()
        .map((name) => `\`/${name}\``)
        .join(', ');
      await interaction.reply({
        content: `**Loaded Commands (${interaction.client.commands?.size ?? 0}):**\n${commandList || 'No commands loaded.'}`,
        ephemeral: true,
      });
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
            .filter((role) => role.id !== interaction.guild.id)
            .sort((a, b) => b.position - a.position)
            .map((role) => role.toString())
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
      if (roles.length) {
        embed.addFields({ name: 'Roles', value: roles.join(', '), inline: false });
      }
      await interaction.reply({ embeds: [embed] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('avatar')
      .setDescription('Show a user avatar at full resolution')
      .addUserOption((option) =>
        option.setName('target').setDescription('User to show').setRequired(false)
      ),
    async execute(interaction) {
      const user = interaction.options.getUser('target') ?? interaction.user;
      await interaction.reply(user.displayAvatarURL({ size: 1024 }));
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('purge')
      .setDescription('Delete between 1 and 100 recent messages in this channel')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
      .addIntegerOption((option) =>
        option.setName('amount').setDescription('Number of messages (1-100)')
          .setMinValue(1).setMaxValue(100).setRequired(true)
      ),
    async execute(interaction) {
      const channel = interaction.channel;
      if (!channel || !('bulkDelete' in channel)) {
        return interaction.reply({ content: 'Cannot bulk delete messages in this channel type.', ephemeral: true });
      }
      const amount = interaction.options.getInteger('amount', true);
      const deleted = await channel.bulkDelete(amount, true);
      await interaction.reply({ content: `Deleted **${deleted.size}** message(s).`, ephemeral: true });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('setname')
      .setDescription("Change the bot's nickname in this server or its global username")
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
      .addStringOption((option) =>
        option.setName('name').setDescription('New name (use "reset" for nickname)')
          .setMinLength(1).setMaxLength(32).setRequired(true)
      )
      .addStringOption((option) =>
        option.setName('scope').setDescription('Server nickname or global username')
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
            return interaction.reply({ content: 'Global usernames must be at least 2 characters long.', ephemeral: true });
          }
          await interaction.client.user.setUsername(newName);
          return interaction.reply({ content: `Updated global bot username to **${newName}**.`, ephemeral: true });
        }

        if (!interaction.guild) {
          return interaction.reply({ content: 'Server nicknames can only be changed inside a server.', ephemeral: true });
        }

        const me = interaction.guild.members.me ?? await interaction.guild.members.fetchMe();
        const nickname = newName.toLowerCase() === 'reset' ? null : newName;
        await me.setNickname(nickname, `Changed by ${interaction.user.tag}`);
        return interaction.reply({
          content: nickname ? `Updated bot nickname to **${nickname}**.` : 'Reset the bot nickname.',
          ephemeral: true,
        });
      } catch (error) {
        return interaction.reply({ content: `Could not change the bot name: \`${error.message}\``, ephemeral: true });
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('poll')
      .setDescription('Create a quick poll with 2 to 4 options')
      .addStringOption((option) => option.setName('question').setDescription('Poll question').setRequired(true))
      .addStringOption((option) => option.setName('option1').setDescription('Option 1').setRequired(true))
      .addStringOption((option) => option.setName('option2').setDescription('Option 2').setRequired(true))
      .addStringOption((option) => option.setName('option3').setDescription('Option 3').setRequired(false))
      .addStringOption((option) => option.setName('option4').setDescription('Option 4').setRequired(false)),
    async execute(interaction) {
      const question = interaction.options.getString('question', true);
      const choices = [
        interaction.options.getString('option1', true),
        interaction.options.getString('option2', true),
        interaction.options.getString('option3'),
        interaction.options.getString('option4'),
      ].filter(Boolean);

      const embed = new EmbedBuilder()
        .setTitle(`ðŸ“Š ${question}`)
        .setDescription(choices.map((choice, index) => `${POLL_EMOJIS[index]} ${choice}`).join('\n\n'))
        .setColor(0xfee75c)
        .setFooter({ text: `Asked by ${interaction.user.tag}` })
        .setTimestamp();

      const message = await interaction.reply({ embeds: [embed], fetchReply: true });
      for (let index = 0; index < choices.length; index += 1) {
        await message.react(POLL_EMOJIS[index]).catch(() => null);
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('ticketpanel')
      .setDescription('Send a panel with a button to open a private support ticket')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addStringOption((option) => option.setName('title').setDescription('Panel title').setRequired(false))
      .addStringOption((option) => option.setName('description').setDescription('Panel instructions').setRequired(false))
      .addRoleOption((option) => option.setName('support_role').setDescription('Support role').setRequired(false))
      .addChannelOption((option) =>
        option.setName('category').setDescription('Ticket category')
          .addChannelTypes(ChannelType.GuildCategory).setRequired(false)
      ),
    async execute(interaction) {
      const title = interaction.options.getString('title') || 'Support Tickets';
      const description = interaction.options.getString('description') ||
        'Click **Create Ticket** below to open a private channel with our support team.';
      const supportRole = interaction.options.getRole('support_role');
      const category = interaction.options.getChannel('category');
      const footerParts = [];
      if (supportRole) footerParts.push(`support:${supportRole.id}`);
      if (category) footerParts.push(`cat:${category.id}`);

      const embed = new EmbedBuilder().setTitle(title).setDescription(description)
        .setColor(0x5865f2).setTimestamp();
      if (footerParts.length) embed.setFooter({ text: footerParts.join(' | ') });

      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(TICKET_IDS.CREATE).setLabel('Create Ticket')
          .setStyle(ButtonStyle.Primary).setEmoji('ðŸŽ«')
      );
      await interaction.reply({ embeds: [embed], components: [row] });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('slowmode')
      .setDescription('Set channel slowmode in seconds (0 disables it)')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
      .addIntegerOption((option) => option.setName('seconds').setDescription('0-21600 seconds')
        .setMinValue(0).setMaxValue(21600).setRequired(true)),
    async execute(interaction) {
      const channel = interaction.channel;
      if (!channel || !('setRateLimitPerUser' in channel)) {
        return interaction.reply({ content: 'Cannot set slowmode in this channel.', ephemeral: true });
      }
      const seconds = interaction.options.getInteger('seconds', true);
      await channel.setRateLimitPerUser(seconds, `Set by ${interaction.user.tag}`);
      await interaction.reply({
        content: seconds === 0 ? 'Slowmode disabled.' : `Slowmode set to **${seconds}s**.`,
        ephemeral: true,
      });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('lock')
      .setDescription('Lock this channel for @everyone')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
    async execute(interaction) {
      if (!interaction.guild || !interaction.channel || !('permissionOverwrites' in interaction.channel)) {
        return interaction.reply({ content: 'Cannot lock this channel.', ephemeral: true });
      }
      await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: false });
      await interaction.reply({ content: 'ðŸ”’ Channel locked for @everyone.' });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('unlock')
      .setDescription('Unlock this channel for @everyone')
      .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels),
    async execute(interaction) {
      if (!interaction.guild || !interaction.channel || !('permissionOverwrites' in interaction.channel)) {
        return interaction.reply({ content: 'Cannot unlock this channel.', ephemeral: true });
      }
      await interaction.channel.permissionOverwrites.edit(interaction.guild.roles.everyone, { SendMessages: null });
      await interaction.reply({ content: 'ðŸ”“ Channel unlocked for @everyone.' });
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('calc')
      .setDescription('Evaluate a basic arithmetic expression')
      .addStringOption((option) => option.setName('expression').setDescription('Example: (15 + 5) * 3').setRequired(true)),
    async execute(interaction) {
      const expression = interaction.options.getString('expression', true).trim();
      // Restrict the input to arithmetic characters before evaluating it.
      if (!/^[\d+\-*/().%\s^]+$/.test(expression)) {
        return interaction.reply({ content: 'Use only numbers and basic arithmetic operators.', ephemeral: true });
      }
      try {
        const normalized = expression.replace(/\^/g, '**');
        // eslint-disable-next-line no-new-func
        const result = Function(`"use strict"; return (${normalized});`)();
        if (typeof result !== 'number' || !Number.isFinite(result)) throw new Error('Invalid result');
        await interaction.reply(`\`${expression}\` = **${result}**`);
      } catch {
        await interaction.reply({ content: 'Invalid math expression.', ephemeral: true });
      }
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('timer')
      .setDescription('Set a countdown timer (1 to 3600 seconds)')
      .addIntegerOption((option) => option.setName('seconds').setDescription('Duration in seconds')
        .setMinValue(1).setMaxValue(3600).setRequired(true))
      .addStringOption((option) => option.setName('label').setDescription('Timer label').setRequired(false)),
    async execute(interaction) {
      const seconds = interaction.options.getInteger('seconds', true);
      const label = interaction.options.getString('label') || 'Timer';
      await interaction.reply(`â±ï¸ **${label}** set for **${seconds}s**.`);
      setTimeout(() => {
        interaction.followUp(`â° <@${interaction.user.id}> **${label}** finished (${seconds}s).`).catch(() => null);
      }, seconds * 1000);
    },
  },
  {
    data: new SlashCommandBuilder()
      .setName('choose')
      .setDescription('Pick one option from a comma-separated list')
      .addStringOption((option) => option.setName('options').setDescription('Example: pizza, tacos, sushi').setRequired(true)),
    async execute(interaction) {
      const items = interaction.options.getString('options', true).split(',').map((item) => item.trim()).filter(Boolean);
      if (items.length < 2) {
        return interaction.reply({ content: 'Provide at least two comma-separated choices.', ephemeral: true });
      }
      await interaction.reply(`ðŸŽ¯ I pick: **${items[Math.floor(Math.random() * items.length)]}**`);
    },
  },
];

export async function handleTicketButton(interaction) {
  if (!interaction.isButton()) return false;
  const { customId, guild, user, channel } = interaction;
  if (!Object.values(TICKET_IDS).includes(customId)) return false;

  if (!guild) {
    await interaction.reply({ content: 'Tickets can only be used inside a server.', ephemeral: true });
    return true;
  }

  if (customId === TICKET_IDS.CREATE) {
    await interaction.deferReply({ ephemeral: true });
    const { supportRoleId, categoryId } = parsePanelMeta(interaction.message);
    const safeUsername = user.username.toLowerCase().replace(/[^a-z0-9-_]/g, '').slice(0, 16) || 'user';
    const ticketName = `ticket-${safeUsername}-${user.id.slice(-4)}`;

    const existing = guild.channels.cache.find(
      (item) => item.type === ChannelType.GuildText && item.name === ticketName
    );
    if (existing) {
      await interaction.editReply({ content: `You already have an open ticket: ${existing}.` });
      return true;
    }

    const permissionOverwrites = [
      { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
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
      name: ticketName,
      type: ChannelType.GuildText,
      parent: categoryId || undefined,
      topic: `opener:${user.id}`,
      permissionOverwrites,
      reason: `Ticket opened by ${user.tag}`,
    });

    const ticketEmbed = new EmbedBuilder()
      .setTitle('Ticket Opened')
      .setDescription(
        `Welcome ${user}! Describe what you need help with and a team member will respond shortly.\n\nUse **Close Ticket** when your issue is resolved.`
      )
      .setColor(0x57f287)
      .setTimestamp();

    const closeRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(TICKET_IDS.CLOSE).setLabel('Close Ticket')
        .setStyle(ButtonStyle.Danger).setEmoji('ðŸ”’')
    );

    await ticketChannel.send({
      content: supportRoleId ? `${user} <@&${supportRoleId}>` : `${user}`,
      embeds: [ticketEmbed],
      components: [closeRow],
    });
    await interaction.editReply({ content: `Ticket created: ${ticketChannel}` });
    return true;
  }

  if (customId === TICKET_IDS.CLOSE) {
    if (!channel || channel.type !== ChannelType.GuildText) {
      await interaction.reply({ content: 'This button only works inside a ticket channel.', ephemeral: true });
      return true;
    }

    const openerId = (channel.topic || '').match(/opener:(\d{17,20})/)?.[1] || null;
    if (openerId) {
      await channel.permissionOverwrites.edit(openerId, { SendMessages: false }).catch(() => null);
    }

    const deleteRow = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(TICKET_IDS.DELETE).setLabel('Delete Channel')
        .setStyle(ButtonStyle.Danger).setEmoji('ðŸ—‘ï¸')
    );
    await interaction.reply({
      content: `ðŸ”’ Ticket closed by ${user}. Click **Delete Channel** to permanently remove this channel.`,
      components: [deleteRow],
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

export default USEFUL_COMMANDS;
