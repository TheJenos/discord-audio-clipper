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

// A clip's audio can be replaced, so copies are kept per version: the clip's
// addedAt, which changes along with its audio.
function clipPath(guildId: string, clipId: string, version: number): string {
  return path.join(CACHE_DIR, guildId, `${clipId}-${version}.pcm`);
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
async function ensureCached(guildId: string, clipId: string, version: unknown): Promise<string> {
  if (!isSafeId(guildId) || !isSafeId(clipId)) throw new Error('Invalid clip ID.');
  if (typeof version !== 'number') throw new Error(`Clip ${clipId} does not exist.`);
  const target = clipPath(guildId, clipId, version);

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
  const version = watched.get(guildId)?.versions.get(clipId) ?? (await fetchVersion(guildId, clipId));
  const file = await ensureCached(guildId, clipId, version);
  const now = new Date();
  // The modification time is what sweep() measures age by.
  await fs.promises.utimes(file, now, now).catch(() => {});

  const shared = loaded.get(file)?.deref();
  if (shared) return shared;
  const pcm = await fs.promises.readFile(file);
  loaded.set(file, new WeakRef(pcm));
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
    ensureCached(guildId, clip.key, version).catch((err) => {
      console.error(`Could not pre-download soundboard clip ${clip.key} in guild ${guildId}:`, err);
    });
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
