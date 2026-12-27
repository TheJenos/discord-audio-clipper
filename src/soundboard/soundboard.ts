import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { VoiceConnection, VoiceConnectionStatus, entersState, getVoiceConnection } from '@discordjs/voice';
import type { VoiceBasedChannel } from 'discord.js';
import { config } from '../config';
import * as soundboardStore from '../store/soundboardStore';
import type { SoundboardClip } from '../store/soundboardStore';
import { connectAndRecord } from '../voice/connect';
import { playSoundFile, stopSound } from '../voice/playSound';
import { normalizeAudio } from './normalizeAudio';

// Everything you can do with soundboard clips, shared by the /soundboard
// command, the posted buttons, and the Activity.

export const MAX_NAME_LENGTH = 60;

/** A failure whose message is meant to be shown to the user as is. */
export class SoundboardError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
  }
}

export function maxFileSizeLabel(): string {
  return `${(config.soundboardMaxFileSizeBytes / (1024 * 1024)).toFixed(1)}MB`;
}

/** Throws if a clip with this name couldn't be saved. Cheap, so call it before transferring the file. */
export function assertCanSave(guildId: string, rawName: string, size?: number): void {
  const displayName = rawName.trim();
  if (!displayName) throw new SoundboardError('The name cannot be empty.');
  if (displayName.length > MAX_NAME_LENGTH) {
    throw new SoundboardError(`The name can be at most ${MAX_NAME_LENGTH} characters.`);
  }
  if (size !== undefined && size > config.soundboardMaxFileSizeBytes) {
    throw new SoundboardError(`That file is too large. Max size is ${maxFileSizeLabel()}.`, 413);
  }
  const replacing = soundboardStore.getClip(guildId, displayName) !== undefined;
  if (!replacing && soundboardStore.getClips(guildId).length >= config.soundboardMaxClips) {
    throw new SoundboardError(
      `This server already has the max of ${config.soundboardMaxClips} soundboard clips. Remove one first.`,
      409
    );
  }
}

/** Adds a clip, replacing any existing one with the same name. */
export async function saveClip(
  guildId: string,
  rawName: string,
  data: Buffer,
  addedBy: string,
  { overwrite = true }: { overwrite?: boolean } = {}
): Promise<SoundboardClip> {
  const assertAllowed = () => {
    assertCanSave(guildId, rawName, data.length);
    if (!overwrite && soundboardStore.getClip(guildId, rawName.trim())) {
      throw new SoundboardError(`There's already a clip named "${rawName.trim()}".`, 409);
    }
  };
  assertAllowed();

  const displayName = rawName.trim();
  const name = displayName.toLowerCase();
  const id = crypto.randomUUID();
  const dir = soundboardStore.clipsDir(guildId);
  const fileName = `${name.replace(/[^a-z0-9_-]/g, '_')}-${id}.mp3`;
  const filePath = path.join(dir, fileName);
  const uploadPath = path.join(os.tmpdir(), `soundboard-upload-${id}`);

  fs.mkdirSync(dir, { recursive: true });
  try {
    await fs.promises.writeFile(uploadPath, data);

    let seconds: number;
    try {
      ({ seconds } = await normalizeAudio(uploadPath, filePath, config.soundboardMaxSeconds));
    } catch (err) {
      console.error(`Rejected soundboard upload for ${guildId}/${name}:`, err);
      throw new SoundboardError("Couldn't read that as audio. Try an mp3, ogg, wav, m4a, flac, opus, or webm file.");
    }
    if (seconds > config.soundboardMaxSeconds + 0.5) {
      throw new SoundboardError(`That clip is too long. Max length is ${config.soundboardMaxSeconds} seconds.`);
    }

    // Someone else may have saved a clip while this one was encoding.
    assertAllowed();

    const clip: SoundboardClip = { name, displayName, fileName, addedBy, addedAt: Date.now(), seconds };
    const replacedFileName = soundboardStore.upsertClip(guildId, clip);
    if (replacedFileName) fs.rm(path.join(dir, replacedFileName), { force: true }, () => {});
    return clip;
  } catch (err) {
    fs.rm(filePath, { force: true }, () => {});
    throw err;
  } finally {
    fs.rm(uploadPath, { force: true }, () => {});
  }
}

/** Deletes a clip and its file. Returns null if there's no clip with that name. */
export function deleteClip(guildId: string, name: string): SoundboardClip | null {
  const removed = soundboardStore.removeClip(guildId, name);
  if (removed) fs.rm(soundboardStore.clipFilePath(guildId, removed), { force: true }, () => {});
  return removed;
}

// Joins in progress. Two people pressing play at once must share one join:
// each connectAndRecord() call would otherwise restart the recording.
const pendingJoins = new Map<string, Promise<VoiceConnection>>();

async function connectionFor(channel: VoiceBasedChannel): Promise<VoiceConnection> {
  const guildId = channel.guild.id;
  const existing = getVoiceConnection(guildId);

  if (existing && existing.joinConfig.channelId !== channel.id) {
    const current = channel.guild.channels.cache.get(existing.joinConfig.channelId ?? '')?.name;
    throw new SoundboardError(
      `I'm currently in ${current ? `"${current}"` : 'another voice channel'}. ` +
        'Join me there to use the soundboard, or ask someone to run /leave first.',
      409
    );
  }

  try {
    const pending = pendingJoins.get(guildId);
    if (pending) return await pending;
    if (existing) return await entersState(existing, VoiceConnectionStatus.Ready, 15_000);

    const join = connectAndRecord(channel).finally(() => pendingJoins.delete(guildId));
    pendingJoins.set(guildId, join);
    return await join;
  } catch (err) {
    console.error(`Failed to join ${channel.id} for soundboard playback:`, err);
    throw new SoundboardError('Could not connect to your voice channel in time.', 503);
  }
}

export interface NowPlaying {
  name: string;
  startedBy: string;
}

const nowPlaying = new Map<string, NowPlaying>();

export function getNowPlaying(guildId: string): NowPlaying | null {
  return nowPlaying.get(guildId) ?? null;
}

/**
 * Plays a clip into the voice channel, joining it first if needed. Resolves
 * once playback has started; await `finished` to wait for it to end.
 */
export async function playClip(
  channel: VoiceBasedChannel,
  clip: SoundboardClip,
  userId: string
): Promise<{ finished: Promise<void> }> {
  const guildId = channel.guild.id;
  const connection = await connectionFor(channel);

  const playing: NowPlaying = { name: clip.name, startedBy: userId };
  nowPlaying.set(guildId, playing);
  const finished = playSoundFile(connection, soundboardStore.clipFilePath(guildId, clip)).finally(() => {
    // A newer clip may have cut this one off and taken its place.
    if (nowPlaying.get(guildId) === playing) nowPlaying.delete(guildId);
  });
  return { finished };
}

/** Stops the current clip, on behalf of someone in the given voice channel. */
export function stopPlayback(channel: VoiceBasedChannel): void {
  if (getVoiceConnection(channel.guild.id)?.joinConfig.channelId !== channel.id) {
    throw new SoundboardError("I'm not playing anything in your voice channel.", 409);
  }
  stopSound(channel.guild.id);
}
