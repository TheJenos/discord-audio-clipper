import { Client, GatewayIntentBits, Collection, Guild, ButtonInteraction } from 'discord.js';
import { getVoiceConnection, getVoiceConnections } from '@discordjs/voice';
import { config } from './config';
import * as recorder from './voice/recorder';
import { connectAndRecord } from './voice/connect';
import * as channelVisits from './voice/channelVisits';
import * as leaveGrace from './voice/leaveGrace';
import { ensureManagerRole } from './soundboard/managerRole';
import { startPlayListener } from './soundboard/playListener';
import * as settingsStore from './store/settingsStore';
import * as soundboardStore from './store/soundboardStore';
import type { Command } from './types';
import joinCommand from './commands/join';
import leaveCommand from './commands/leave';
import clipCommand from './commands/clip';
import autojoinCommand from './commands/autojoin';
import voiceclipCommand from './commands/voiceclip';
import soundboardCommand from './commands/soundboard';
import soundboardRoleCommand from './commands/soundboardRole';

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
});

client.commands = new Collection<string, Command>();
for (const command of [
  joinCommand,
  leaveCommand,
  clipCommand,
  autojoinCommand,
  voiceclipCommand,
  soundboardCommand,
  soundboardRoleCommand,
]) {
  client.commands.set(command.data.name, command);
}

// Convenience for local development: auto-join this channel on startup if it
// exists, so there's no need to manually /join on every dev-server restart.
const DEV_AUTO_JOIN_CHANNEL_ID = '707093966490828813';

client.once('clientReady', async (readyClient) => {
  console.log(`Logged in as ${readyClient.user.tag}`);
  startPlayListener(readyClient);

  if (process.env.TS_NODE_DEV) {
    try {
      const channel = await readyClient.channels.fetch(DEV_AUTO_JOIN_CHANNEL_ID);
      if (channel?.isVoiceBased()) {
        await connectAndRecord(channel);
        console.log(`[dev] Auto-joined voice channel ${channel.name}`);
      }
    } catch (err) {
      console.error(`[dev] Could not auto-join channel ${DEV_AUTO_JOIN_CHANNEL_ID}:`, err);
    }
  }
});

// Joined a new server. Servers it was already in use /soundboard-role.
client.on('guildCreate', async (guild) => {
  try {
    await ensureManagerRole(guild);
  } catch (err) {
    console.error(`Could not create the soundboard role in guild ${guild.id} (does the bot have Manage Roles?):`, err);
  }
});

client.on('interactionCreate', async (interaction) => {
  if (interaction.isButton()) {
    await handleSoundboardButton(interaction);
    return;
  }

  if (!interaction.isChatInputCommand()) return;

  const command = client.commands.get(interaction.commandName);
  if (!command) return;

  // The app can be installed in a server with only the `applications.commands`
  // scope, in which case the commands show up but the bot user is not a member
  // and `interaction.guild` is null. Answer explicitly rather than falling
  // through to a silent 3-second interaction timeout.
  if (!interaction.guild) {
    await interaction.reply({
      content:
        "I'm not a member of this server, so I can't use its voice channels. " +
        'Ask an admin to re-invite me with the `bot` scope.',
      ephemeral: true,
    });
    return;
  }

  try {
    await command.execute(interaction);
  } catch (err) {
    console.error(`Error executing /${interaction.commandName}:`, err);
    const content = 'There was an error running this command.';
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply({ content });
    } else {
      await interaction.reply({ content, ephemeral: true });
    }
  }
});

const SOUNDBOARD_BUTTON_PREFIX = 'sb:';

async function handleSoundboardButton(interaction: ButtonInteraction): Promise<void> {
  if (!interaction.customId.startsWith(SOUNDBOARD_BUTTON_PREFIX)) return;
  if (!interaction.guild) return;

  const name = interaction.customId.slice(SOUNDBOARD_BUTTON_PREFIX.length);
  const clip = soundboardStore.getClip(interaction.guild.id, name);

  if (!clip) {
    await interaction.reply({
      content: "That clip no longer exists. Ask someone to run `/soundboard post` to refresh this message.",
      ephemeral: true,
    });
    return;
  }

  const member = await interaction.guild.members.fetch(interaction.user.id);
  const channel = member.voice.channel;
  if (!channel) {
    await interaction.reply({ content: 'Join a voice channel first to hear the soundboard.', ephemeral: true });
    return;
  }

  await interaction.deferReply({ ephemeral: true });

  try {
    const { finished } = await playClip(channel, clip, interaction.user.id);
    await finished;
    await interaction.editReply(`🔊 Played **${clip.displayName}**.`);
  } catch (err) {
    if (err instanceof SoundboardError) {
      await interaction.editReply(err.message);
      return;
    }
    console.error(`Failed to play soundboard clip ${clip.name} in guild ${interaction.guild.id}:`, err);
    await interaction.editReply('Something went wrong while playing that clip.');
  }
}

// Leaves and stops recording after a grace period once a channel empties,
// aborting if someone rejoins before the timer fires.
function scheduleAutoLeave(guild: Guild): void {
  leaveGrace.scheduleLeave(guild.id, config.leaveGraceSeconds * 1000, () => {
    const connection = getVoiceConnection(guild.id);
    // Away playing a sound elsewhere: this is checked again once it's back.
    if (!connection || channelVisits.isVisiting(guild.id)) return;

    const channel = guild.members.me?.voice.channel;
    const humansRemaining = channel?.members.filter((m) => !m.user.bot).size ?? 0;
    if (humansRemaining > 0) return;

    recorder.stopRecording(guild.id);
    connection.destroy();
  });
}

function updateAutoLeave(guild: Guild): void {
  const channel = guild.members.me?.voice.channel;
  const humansRemaining = channel?.members.filter((m) => !m.user.bot).size ?? 0;

  if (humansRemaining === 0) {
    scheduleAutoLeave(guild);
  } else {
    leaveGrace.cancelScheduledLeave(guild.id);
  }
}

// Its home channel may have emptied while the bot was playing a sound elsewhere.
channelVisits.setOnReturn((channel) => updateAutoLeave(channel.guild));

client.on('voiceStateUpdate', async (oldState, newState) => {
  const guild = newState.guild;
  const connection = getVoiceConnection(guild.id);

  if (connection) {
    if (!channelVisits.isVisiting(guild.id)) updateAutoLeave(guild);
    return;
  }

  // Auto-join a channel once enough members have gathered in it, if enabled
  // for this guild and the channel isn't excluded.
  if (!settingsStore.isAutoJoinEnabled(guild.id)) return;

  const channel = newState.channel;
  if (!channel) return;
  if (settingsStore.isChannelExcluded(guild.id, channel.id)) return;

  const humanCount = channel.members.filter((m) => !m.user.bot).size;
  if (humanCount < config.autoJoinMinMembers) return;

  try {
    await connectAndRecord(channel);
  } catch (err) {
    console.error(`Auto-join failed in guild ${guild.id}:`, err);
  }
});

// Disconnects from every voice channel the bot is in so it doesn't linger
// after the process exits (e.g. on Ctrl+C or a dev-mode restart).
async function shutdown(): Promise<void> {
  for (const [guildId, connection] of getVoiceConnections()) {
    leaveGrace.cancelScheduledLeave(guildId);
    recorder.stopRecording(guildId);

    try {
      // Properly disconnect by first signaling the adapter, then destroy
      // https://discordjs.guide/voice/voice-connections.html#manual-cleanup
      const channel = connection.joinConfig.channelId;
      await connection.disconnect();
      connection.destroy();

      console.log(`[dev] Properly disconnected from voice channel ${channel}`);
    } catch (err) {
      console.error(`[dev] Error disconnecting from voice connection in guild ${guildId}:`, err);
      // Still attempt destroy
      connection.destroy();
    }
  }
  await client.destroy();
  process.exit(0);
}

process.on('SIGINT', () => { shutdown(); });
process.on('SIGTERM', () => { shutdown(); });

client.login(config.token);
