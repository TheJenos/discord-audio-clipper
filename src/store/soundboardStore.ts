import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';

// Per-guild soundboard clips (uploaded audio files played back on button
// press) and the locations of the button messages posted for them, persisted
// to a JSON file so they survive restarts. Mirrors settingsStore.ts's
// load/cache/atomic-write pattern.
export interface SoundboardClip {
  /** Lowercased lookup key, also used in button custom IDs. */
  name: string;
  /** Original casing, shown on the button label. */
  displayName: string;
  /** Filename within this guild's soundboard directory (see clipsDir). */
  fileName: string;
  addedBy: string;
  addedAt: number;
  /** Missing on clips saved before durations were tracked. */
  seconds?: number;
}

export interface SoundboardMessageRef {
  channelId: string;
  messageId: string;
}

interface GuildSoundboard {
  clips: SoundboardClip[];
  messages: SoundboardMessageRef[];
}

const dataFile = path.join(config.dataDir, 'soundboard.json');

type StoreShape = Record<string, GuildSoundboard>;

function load(): StoreShape {
  try {
    return JSON.parse(fs.readFileSync(dataFile, 'utf8')) as StoreShape;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.error(`Failed to read soundboard file at ${dataFile}, starting with empty soundboard:`, err);
    }
    return {};
  }
}

let cache: StoreShape = load();

function persist(): void {
  fs.mkdirSync(config.dataDir, { recursive: true });
  const tmpFile = `${dataFile}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(cache, null, 2));
  fs.renameSync(tmpFile, dataFile);
}

function getGuildSoundboard(guildId: string): GuildSoundboard {
  return cache[guildId] ?? { clips: [], messages: [] };
}

/** Where a guild's uploaded soundboard audio files live on disk. */
export function clipsDir(guildId: string): string {
  return path.join(config.dataDir, 'soundboard', guildId);
}

export function clipFilePath(guildId: string, clip: SoundboardClip): string {
  return path.join(clipsDir(guildId), clip.fileName);
}

export function getClips(guildId: string): SoundboardClip[] {
  return [...getGuildSoundboard(guildId).clips].sort((a, b) => a.displayName.localeCompare(b.displayName));
}

export function getClip(guildId: string, name: string): SoundboardClip | undefined {
  return getGuildSoundboard(guildId).clips.find((clip) => clip.name === name.toLowerCase());
}

/**
 * Adds or replaces the clip with this name. Returns the fileName of a
 * previous clip that was replaced (if any), so the caller can delete its
 * now-orphaned file from disk.
 */
export function upsertClip(guildId: string, clip: SoundboardClip): string | null {
  const board = getGuildSoundboard(guildId);
  const existingIndex = board.clips.findIndex((c) => c.name === clip.name);
  const replacedFileName = existingIndex === -1 ? null : board.clips[existingIndex].fileName;

  const clips = [...board.clips];
  if (existingIndex === -1) {
    clips.push(clip);
  } else {
    clips[existingIndex] = clip;
  }

  cache[guildId] = { ...board, clips };
  persist();
  return replacedFileName;
}

/** Removes the clip with this name. Returns it (so the caller can delete its file), or null if not found. */
export function removeClip(guildId: string, name: string): SoundboardClip | null {
  const board = getGuildSoundboard(guildId);
  const clip = board.clips.find((c) => c.name === name.toLowerCase());
  if (!clip) return null;

  cache[guildId] = { ...board, clips: board.clips.filter((c) => c.name !== clip.name) };
  persist();
  return clip;
}

export function getMessages(guildId: string): SoundboardMessageRef[] {
  return getGuildSoundboard(guildId).messages;
}

export function setMessages(guildId: string, messages: SoundboardMessageRef[]): void {
  const board = getGuildSoundboard(guildId);
  cache[guildId] = { ...board, messages };
  persist();
}
