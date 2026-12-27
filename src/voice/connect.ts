import { joinVoiceChannel, VoiceConnectionStatus, entersState, getVoiceConnection, VoiceConnection } from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import * as recorder from './recorder';
import { attachWakeWordHandler } from './wakeClip';
import { unwatchClips, watchClips } from '../soundboard/clipCache';

const CONNECT_TIMEOUT_MS = 15_000;
const MOVE_TIMEOUT_MS = 15_000;
// How long Discord gets to start handing the connection to a new voice server
// after a move, before concluding that the current one is being kept.
const HANDOVER_GRACE_MS = 1_500;

/** Moves an existing connection to another channel, keeping any recording. */
export async function moveTo(connection: VoiceConnection, channel: VoiceBasedChannel): Promise<void> {
  // Gives up as soon as the bot is told to leave, or when it takes too long.
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), MOVE_TIMEOUT_MS);

  let handoverStarted = false;
  const onStateChange = (_old: unknown, { status }: { status: VoiceConnectionStatus }) => {
    if (status !== VoiceConnectionStatus.Ready) handoverStarted = true;
    if (status === VoiceConnectionStatus.Destroyed) giveUp.abort();
  };
  connection.on('stateChange', onStateChange);

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, giveUp.signal);
    if (!connection.rejoin({ channelId: channel.id, selfDeaf: false, selfMute: false })) {
      throw new Error('The voice connection is gone.');
    }
    // The library reports the channel we asked for straight away; the guild's
    // voice state is Discord's word that we are really there.
    await waitUntil(() => channel.guild.members.me?.voice.channelId === channel.id, giveUp.signal);
    const graceOver = AbortSignal.any([giveUp.signal, AbortSignal.timeout(HANDOVER_GRACE_MS)]);
    await waitUntil(() => handoverStarted, graceOver).catch(() => {});
    await entersState(connection, VoiceConnectionStatus.Ready, giveUp.signal);
  } finally {
    clearTimeout(timer);
    connection.off('stateChange', onStateChange);
  }
}

async function waitUntil(condition: () => boolean, giveUp: AbortSignal): Promise<void> {
  while (!condition()) {
    if (giveUp.aborted) throw new Error('Discord did not move the bot in time.');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

// Joins a voice channel and starts recording. Shared by /join, auto-join and
// the soundboard so they all connect the same way.
export async function connectAndRecord(channel: VoiceBasedChannel): Promise<VoiceConnection> {
  const guildId = channel.guild.id;
  const existing = getVoiceConnection(guildId);

  let connection: VoiceConnection;
  if (existing?.state.status === VoiceConnectionStatus.Ready && existing.joinConfig.channelId !== channel.id) {
    connection = existing;
    await moveTo(connection, channel);
  } else {
    connection = joinVoiceChannel({
      channelId: channel.id,
      guildId,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
    });
    try {
      await entersState(connection, VoiceConnectionStatus.Ready, CONNECT_TIMEOUT_MS);
    } catch (err) {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      throw err;
    }
  }

  const recording = recorder.startRecording(guildId, connection);
  attachWakeWordHandler(channel, recording);

  // Have every soundboard clip on disk before anyone presses one.
  if (connection !== existing) {
    connection.on('stateChange', (_old, { status }) => {
      if (status === VoiceConnectionStatus.Destroyed) unwatchClips(guildId);
    });
  }
  watchClips(guildId);
  return connection;
}
