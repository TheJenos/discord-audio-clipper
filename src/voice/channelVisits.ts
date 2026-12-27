import { VoiceConnection, VoiceConnectionStatus, getVoiceConnection } from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import { connectAndRecord, moveTo } from './connect';
import { playMixed } from './mixPlayer';
import * as recorder from './recorder';

// Plays sounds in whichever channel they were asked for. A bot can only be in
// one voice channel per server, so:
//  - in no channel: it joins, plays, and stays (recording, like /join)
//  - already there: the sound joins the mix immediately
//  - in another one ("home"): it lets the current sounds finish, visits the
//    other channel, plays everything asked for there at once, and goes home
// Recording is paused while visiting, so home's /clip never contains another
// channel's conversation.

const MAX_WAITING = 32;

/** A failure whose message is meant to be shown to the user as is. */
export class PlaybackError extends Error {}

interface Request {
  channel: VoiceBasedChannel;
  sound: Promise<Buffer>;
  started: () => void;
  failed: (err: unknown) => void;
}

interface GuildState {
  /** Requests for channels the bot isn't in yet, oldest first. */
  waiting: Request[];
  /** Sounds being loaded or played in the current channel. */
  playing: Set<Promise<void>>;
  /** Where to go back to, while visiting another channel. */
  home: VoiceBasedChannel | null;
  /** Set when /join picked a new home mid-visit. */
  homeChanged: boolean;
  /** The running trip loop, if any. */
  trip: Promise<void> | null;
}

const states = new Map<string, GuildState>();
let onReturn: (channel: VoiceBasedChannel) => void = () => {};

function stateFor(guildId: string): GuildState {
  let state = states.get(guildId);
  if (!state) {
    state = { waiting: [], playing: new Set(), home: null, homeChanged: false, trip: null };
    states.set(guildId, state);
  }
  return state;
}

function liveConnection(guildId: string): VoiceConnection | undefined {
  const connection = getVoiceConnection(guildId);
  if (connection?.state.status === VoiceConnectionStatus.Disconnected) {
    // Kicked from the channel, or lost it for good. Start afresh.
    recorder.stopRecording(guildId);
    connection.destroy();
    return undefined;
  }
  return connection;
}

/** Called with the home channel each time the bot gets back from a visit. */
export function setOnReturn(callback: (channel: VoiceBasedChannel) => void): void {
  onReturn = callback;
}

/** True while the bot is away from its home channel, or on its way. */
export function isVisiting(guildId: string): boolean {
  return Boolean(states.get(guildId)?.home);
}

/** Drops everything waiting to play, and any plan to go home. For when the bot is told to leave. */
export function cancelVisits(guildId: string): void {
  const state = states.get(guildId);
  if (!state) return;
  state.home = null;
  for (const request of state.waiting.splice(0)) request.failed(new PlaybackError('The bot was told to leave.'));
}

/** Joins a channel to stay. Mid-visit, that means going there instead of back home. */
export async function joinToStay(channel: VoiceBasedChannel): Promise<void> {
  const state = stateFor(channel.guild.id);
  if (state.trip && state.home) {
    state.home = channel;
    state.homeChanged = true;
    await state.trip;
    if (getVoiceConnection(channel.guild.id)?.joinConfig.channelId !== channel.id) {
      throw new Error(`Could not move to ${channel.id}`);
    }
    return;
  }
  await connectAndRecord(channel);
}

function startPlaying(state: GuildState, connection: VoiceConnection, request: Request): void {
  const done = request.sound
    .then((pcm) => {
      const ended = playMixed(connection, pcm);
      request.started();
      return ended;
    })
    .catch(request.failed)
    .finally(() => state.playing.delete(done));
  state.playing.add(done);
}

/**
 * Plays a sound in a channel, going there first if needed. Resolves once it
 * has started playing.
 */
export function playInChannel(channel: VoiceBasedChannel, sound: Promise<Buffer>): Promise<void> {
  sound.catch(() => {}); // Reported through `failed`, however long it waits its turn.
  const guildId = channel.guild.id;
  const state = stateFor(guildId);

  return new Promise((started, failed) => {
    const request: Request = { channel, sound, started, failed };

    // While someone in another channel is waiting, new sounds here wait too.
    // Otherwise a busy channel could keep the bot from ever getting to them.
    const connection = liveConnection(guildId);
    if (connection?.joinConfig.channelId === channel.id && state.waiting.length === 0 && !movingGuilds.has(guildId)) {
      startPlaying(state, connection, request);
      return;
    }

    if (state.waiting.length >= MAX_WAITING) {
      failed(new PlaybackError('Too many sounds are waiting already.'));
      return;
    }
    state.waiting.push(request);
    startTrip(guildId, state);
  });
}

function startTrip(guildId: string, state: GuildState): void {
  state.trip ??= runTrips(guildId, state).finally(() => {
    state.trip = null;
    // Something may have been added just as the last trip wrapped up.
    if (state.waiting.length > 0) startTrip(guildId, state);
  });
}

const movingGuilds = new Set<string>();

async function whileMoving<T>(guildId: string, move: () => Promise<T>): Promise<T> {
  movingGuilds.add(guildId);
  try {
    return await move();
  } finally {
    movingGuilds.delete(guildId);
  }
}

async function finishPlaying(state: GuildState): Promise<void> {
  while (state.playing.size > 0) await Promise.all(state.playing);
}

async function runTrips(guildId: string, state: GuildState): Promise<void> {
  // Let presses made in the same instant travel together.
  await Promise.resolve();

  for (;;) {
    while (state.waiting.length > 0) await serveNextChannel(guildId, state);
    if (!state.home) return;
    await finishPlaying(state);
    if (state.waiting.length === 0) await goHome(guildId, state);
    if (state.waiting.length === 0) return;
  }
}

async function serveNextChannel(guildId: string, state: GuildState): Promise<void> {
  const { channel } = state.waiting[0];
  const isHere = (request: Request) => request.channel.id === channel.id;

  let connection = liveConnection(guildId);
  try {
    if (!connection) {
      state.home = null;
      connection = await whileMoving(guildId, () => connectAndRecord(channel));
    } else if (connection.joinConfig.channelId !== channel.id) {
      // Don't go anywhere for a clip that turns out to be broken.
      const [sound] = await Promise.allSettled([state.waiting[0].sound]);
      if (sound.status === 'rejected') {
        state.waiting.shift()?.failed(sound.reason);
        return;
      }
      await finishPlaying(state);
      if (state.waiting.length === 0) return; // Told to leave in the meantime.
      connection = liveConnection(guildId);
      if (!connection) return; // Disconnected while waiting; the next round joins afresh.

      if (!channel.joinable) throw new PlaybackError("I don't have access to your voice channel, or it's full.");
      const current = channel.guild.channels.cache.get(connection.joinConfig.channelId ?? '');
      if (!state.home && current?.isVoiceBased()) state.home = current;

      if (state.home?.id === channel.id) {
        await goHome(guildId, state);
        connection = liveConnection(guildId);
        if (!connection) return;
      } else {
        recorder.getRecording(guildId)?.pause();
        const active = connection;
        await whileMoving(guildId, () => moveTo(active, channel));
      }
    }
  } catch (err) {
    if (!(err instanceof PlaybackError)) console.error(`Could not go to ${channel.id} to play a sound:`, err);
    const reason = err instanceof PlaybackError ? err : new PlaybackError("Couldn't connect to your voice channel.");
    for (const request of state.waiting.filter(isHere)) request.failed(reason);
    state.waiting = state.waiting.filter((request) => !isHere(request));
    return;
  }

  const requests = state.waiting.filter(isHere);
  state.waiting = state.waiting.filter((request) => !isHere(request));
  for (const request of requests) startPlaying(state, connection, request);
}

async function goHome(guildId: string, state: GuildState): Promise<void> {
  // /join can pick a different home while the move is under way.
  while (state.home) {
    const home = state.home;
    const restart = state.homeChanged;
    state.homeChanged = false;

    const connection = liveConnection(guildId);
    if (!connection) {
      state.home = null; // Told to leave, or kicked: there's nothing to go back to.
      return;
    }

    try {
      await whileMoving(guildId, async () => {
        if (restart) {
          await connectAndRecord(home);
        } else {
          if (connection.joinConfig.channelId !== home.id) await moveTo(connection, home);
          recorder.getRecording(guildId)?.resume();
        }
      });
    } catch (err) {
      if (state.home === home) state.home = null;
      console.error(`Could not return to ${home.id}, leaving voice in guild ${guildId}:`, err);
      // Unless it was told to leave, and may have been asked back in since.
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) {
        recorder.stopRecording(guildId);
        connection.destroy();
      }
      return;
    }

    if (state.home === home && !state.homeChanged) {
      state.home = null;
      onReturn(home);
    }
  }
}
