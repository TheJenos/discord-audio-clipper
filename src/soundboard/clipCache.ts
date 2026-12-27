import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DataSnapshot } from 'firebase-admin/database';
import { decodeAudio } from './decodeAudio';
import { getSoundboardDatabase } from './firebase';

// Clips live in Firebase. This keeps decoded copies in the OS temp directory
// so a press plays without waiting on a download: everything in a server is
// fetched as soon as the bot joins a channel there, and files are thrown away
// a day after they were last downloaded or played.

const CACHE_DIR = path.join(os.tmpdir(), 'discord-soundboard');
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const MAX_CLIP_SECONDS = 60;
const MAX_CONCURRENT_DOWNLOADS = 3;

const isSafeId = (id: string) => /^[A-Za-z0-9_-]{1,64}$/.test(id);

function clipPath(guildId: string, clipId: string): string {
  return path.join(CACHE_DIR, guildId, `${clipId}.pcm`);
}

const downloads = new Map<string, Promise<void>>();
let activeDownloads = 0;
const waitingForSlot: Array<() => void> = [];

async function download(guildId: string, clipId: string, target: string): Promise<void> {
  if (activeDownloads >= MAX_CONCURRENT_DOWNLOADS) {
    await new Promise<void>((resolve) => waitingForSlot.push(resolve));
  }
  activeDownloads++;

  const upload = `${target}.upload`;
  const partial = `${target}.part`;
  try {
    const database = getSoundboardDatabase();
    if (!database) throw new Error('Firebase is not configured.');
    const encoded: unknown = (await database.ref(`audio/${guildId}/${clipId}`).get()).val();
    if (typeof encoded !== 'string') throw new Error(`Clip ${clipId} has no audio in Firebase.`);

    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await fs.promises.writeFile(upload, Buffer.from(encoded, 'base64'));
    await decodeAudio(upload, partial, MAX_CLIP_SECONDS);
    await fs.promises.rename(partial, target);
  } finally {
    await Promise.all([upload, partial].map((file) => fs.promises.rm(file, { force: true }).catch(() => {})));
    activeDownloads--;
    waitingForSlot.shift()?.();
  }
}

/** Makes sure a clip is on disk, downloading it if it isn't. */
async function ensureCached(guildId: string, clipId: string): Promise<string> {
  if (!isSafeId(guildId) || !isSafeId(clipId)) throw new Error('Invalid clip ID.');
  const target = clipPath(guildId, clipId);

  let pending = downloads.get(target);
  if (!pending) {
    if (fs.existsSync(target)) return target;
    pending = download(guildId, clipId, target).finally(() => downloads.delete(target));
    downloads.set(target, pending);
  }
  await pending;
  return target;
}

// Lets overlapping plays of one clip share its samples in memory.
const loaded = new Map<string, WeakRef<Buffer>>();

/** The clip's 48kHz/stereo/16-bit PCM. */
export async function loadClip(guildId: string, clipId: string): Promise<Buffer> {
  const file = await ensureCached(guildId, clipId);
  const now = new Date();
  // The modification time is what sweep() measures age by.
  await fs.promises.utimes(file, now, now).catch(() => {});

  const shared = loaded.get(file)?.deref();
  if (shared) return shared;
  const pcm = await fs.promises.readFile(file);
  loaded.set(file, new WeakRef(pcm));
  return pcm;
}

function forgetClip(guildId: string, clipId: string): void {
  const file = clipPath(guildId, clipId);
  loaded.delete(file);
  fs.rm(file, { force: true }, () => {});
}

const watched = new Map<string, () => void>();

/** Downloads all of a server's clips, then keeps up with additions and deletions until unwatched. */
export function watchClips(guildId: string): void {
  const database = getSoundboardDatabase();
  if (!database || watched.has(guildId)) return;

  const ref = database.ref(`clips/${guildId}`);
  const onAdded = (clip: DataSnapshot) => {
    ensureCached(guildId, clip.key ?? '').catch((err) => {
      console.error(`Could not pre-download soundboard clip ${clip.key} in guild ${guildId}:`, err);
    });
  };
  const onRemoved = (clip: DataSnapshot) => {
    if (clip.key && isSafeId(clip.key)) forgetClip(guildId, clip.key);
  };
  const onError = (err: Error) => console.error(`Lost the soundboard clip list for guild ${guildId}:`, err);
  ref.on('child_added', onAdded, onError);
  ref.on('child_removed', onRemoved, onError);
  watched.set(guildId, () => {
    ref.off('child_added', onAdded);
    ref.off('child_removed', onRemoved);
  });
}

export function unwatchClips(guildId: string): void {
  watched.get(guildId)?.();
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
