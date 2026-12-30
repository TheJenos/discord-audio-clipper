import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DataSnapshot } from 'firebase-admin/database';
import { decodeAudio } from './decodeAudio';
import { getSoundboardDatabase } from './firebase';
import { downloadInstant } from './instants';
import { skipLeadingSilence } from './leadingSilence';

// Clips live in Firebase. This keeps decoded copies in the OS temp directory
// so a press plays without waiting on a download: everything in a server is
// fetched when the bot starts, and again when it joins a channel there if it's
// gone. Files are thrown away a day after they were last downloaded or played.

const CACHE_DIR = path.join(os.tmpdir(), 'discord-soundboard');
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_CLIP_SECONDS = 60;
const MAX_CONCURRENT_DOWNLOADS = 3;
const MAX_LOADED_BYTES = 64 * 1024 * 1024;

const isSafeId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

// A clip's audio can be replaced, so copies are kept per version: the clip's
// addedAt, which changes along with its audio.
function clipPath(guildId: string, clipId: string, version: number): string {
  return path.join(CACHE_DIR, guildId, `${clipId}-${version}.pcm`);
}

const downloads = new Map<string, Promise<void>>();
let activeDownloads = 0;
const waitingForSlot: Array<() => void> = [];

async function download(target: string, fetchAudio: () => Promise<Buffer>): Promise<void> {
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    await new Promise<void>((resolve) => waitingForSlot.push(resolve));
  }
  activeDownloads++;

  const upload = `${target}.upload`;
  const partial = `${target}.part`;
  try {
    const audio = await fetchAudio();
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(upload, audio);
    await decodeAudio(upload, partial, MAX_CLIP_SECONDS);
    await fs.promises.rename(partial, target);
  } finally {
    await Promise.all([upload, partial].map((file) => fs.promises.rm(file, { force: true }).catch(() => {})));
    activeDownloads--;
    waitingForSlot.shift()?.();
  }
}

async function fetchClipAudio(guildId: string, clipId: string): Promise<Buffer> {
  const database = getSoundboardDatabase();
  if (!database) throw new Error('Firebase is not configured.');
  const encoded: unknown = (await database.ref(`audio/${guildId}/${clipId}`).get()).val();
  if (typeof encoded !== 'string') throw new Error(`Clip ${clipId} has no audio in Firebase.`);
  return Buffer.from(encoded, 'base64');
}

/** Makes sure a decoded file is on disk, downloading it if it isn't. */
async function ensureFile(target: string, fetchAudio: () => Promise<Buffer>): Promise<void> {
  let pending = downloads.get(target);
  if (!pending) {
    if (fs.existsSync(target)) return;
    pending = download(target, fetchAudio).finally(() => downloads.delete(target));
    downloads.set(target, pending);
  }
  await pending;
}

/** Makes sure a clip is on disk. Returns where. */
async function ensureCached(guildId: string, clipId: string, version: unknown): Promise<string> {
  if (!isSafeId(guildId) || !isSafeId(clipId)) throw new Error('Invalid clip ID.');
  if (typeof version !== 'number') throw new Error(`Clip ${clipId} does not exist.`);
  const target = clipPath(guildId, clipId, version);
  await ensureFile(target, () => fetchClipAudio(guildId, clipId));
  return target;
}

// Recently played clips, oldest first, so pressing one again doesn't read the disk.
const loaded = new Map<string, Buffer>();

function keepLoaded(file: string, pcm: Buffer): void {
  loaded.delete(file);
  loaded.set(file, pcm);
  let total = 0;
  for (const { byteLength } of loaded.values()) total += byteLength;
  for (const [oldest, { byteLength }] of loaded) {
    if (total <= MAX_LOADED_BYTES) break;
    loaded.delete(oldest);
    total -= byteLength;
  }
}

/** The clip's 48kHz/stereo/16-bit PCM, from where its sound begins. */
export async function loadClip(guildId: string, clipId: string): Promise<Buffer> {
  const version = watched.get(guildId)?.versions.get(clipId) ?? (await fetchVersion(guildId, clipId));
  return readPcm(await ensureCached(guildId, clipId, version));
}

/** A MyInstants sound, as the same kind of PCM. */
export async function loadInstant(name: string): Promise<Buffer> {
  // Hashed, because names can differ only in capitals, which some disks ignore.
  const file = path.join(CACHE_DIR, 'instants', `${createHash('sha256').update(name).digest('hex')}.pcm`);
  await ensureFile(file, () => downloadInstant(name));
  return readPcm(file);
}

async function readPcm(file: string): Promise<Buffer> {
  const now = new Date();
  // The modification time is what sweep() measures age by.
  await fs.promises.utimes(file, now, now).catch(() => {});

  const pcm = loaded.get(file) ?? skipLeadingSilence(await fs.promises.readFile(file));
  keepLoaded(file, pcm);
  return pcm;
}

async function fetchVersion(guildId: string, clipId: string): Promise<unknown> {
  if (!isSafeId(guildId) || !isSafeId(clipId)) throw new Error('Invalid clip ID.');
  return (await getSoundboardDatabase()?.ref(`clips/${guildId}/${clipId}/addedAt`).get())?.val();
}

function forgetClip(guildId: string, clipId: string, version: number): void {
  const file = clipPath(guildId, clipId, version);
  loaded.delete(file);
  fs.rm(file, { force: true }, () => {});
}

const watched = new Map<string, { versions: Map<string, number>; stop: () => void }>();

function preDownload(guildId: string, clipId: string, version: number): void {
  ensureCached(guildId, clipId, version).catch((err) => {
    console.error(`Could not pre-download soundboard clip ${clipId} in guild ${guildId}:`, err);
  });
}

/** Downloads again whichever of a watched server's clips have been thrown away. */
export function refreshClips(guildId: string): void {
  for (const [clipId, version] of watched.get(guildId)?.versions ?? []) preDownload(guildId, clipId, version);
}

/** Downloads all of a server's clips, then keeps up with changes to them until unwatched. */
export function watchClips(guildId: string): void {
  const database = getSoundboardDatabase();
  if (!database || watched.has(guildId)) return;

  const ref = database.ref(`clips/${guildId}`);
  const versions = new Map<string, number>();
  const onRemoved = (clip: DataSnapshot) => {
    const version = versions.get(clip.key ?? '');
    if (!clip.key || version === undefined) return;
    versions.delete(clip.key);
    forgetClip(guildId, clip.key, version);
  };
  const onAddedOrChanged = (clip: DataSnapshot) => {
    const version: unknown = clip.child('addedAt').val();
    if (!clip.key || !isSafeId(clip.key) || typeof version !== 'number') return;
    // Renamed or moved, but still the same audio.
    if (versions.get(clip.key) === version) return;
    onRemoved(clip);
    versions.set(clip.key, version);
    preDownload(guildId, clip.key, version);
  };
  const onError = (err: Error) => console.error(`Lost the soundboard clip list for guild ${guildId}:`, err);
  ref.on('child_added', onAddedOrChanged, onError);
  ref.on('child_changed', onAddedOrChanged, onError);
  ref.on('child_removed', onRemoved, onError);
  watched.set(guildId, {
    versions,
    stop: () => {
      ref.off('child_added', onAddedOrChanged);
      ref.off('child_changed', onAddedOrChanged);
      ref.off('child_removed', onRemoved);
    },
  });
}

export function unwatchClips(guildId: string): void {
  watched.get(guildId)?.stop();
  watched.delete(guildId);
}

/** Deletes cached files that haven't been downloaded or played for a day. */
export async function sweep(now = Date.now()): Promise<void> {
  const guildDirs = await fs.promises.readdir(CACHE_DIR).catch(() => []);
  for (const guildDir of guildDirs) {
    const dir = path.join(CACHE_DIR, guildDir);
    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      const file = path.join(dir, name);
      const stats = await fs.promises.stat(file).catch(() => null);
      if (!stats || now - stats.mtimeMs < MAX_AGE_MS) continue;
      loaded.delete(file);
      await fs.promises.rm(file, { force: true }).catch(() => {});
    }
  }
}

export function startSweeping(): void {
  const run = () => void sweep().catch((err) => console.error('Could not clean up old soundboard files:', err));
  run();
  setInterval(run, SWEEP_INTERVAL_MS).unref();
}
