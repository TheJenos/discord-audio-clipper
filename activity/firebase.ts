import { initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  connectAuthEmulator,
  inMemoryPersistence,
  indexedDBLocalPersistence,
  initializeAuth,
  signInAnonymously,
  signOut,
} from 'firebase/auth';
import {
  connectDatabaseEmulator,
  forceWebSockets,
  get,
  equalTo,
  getDatabase,
  limitToLast,
  onValue,
  orderByChild,
  push,
  query,
  ref,
  serverTimestamp,
  set,
  update,
} from 'firebase/database';

import type { Instant } from './instants';

export interface Clip {
  id: string;
  name: string;
  seconds: number;
  emoji?: string;
  /** Lowest first. Clips from before there was an order have none. */
  order?: number;
  /** Changes whenever the audio does. */
  addedAt: number;
}

/** What the bot says about this person changing sounds in this server. */
export interface Access {
  canEdit: boolean;
  reason?: 'sign-in' | 'role' | 'no-role' | 'not-set-up' | 'error';
  /** The name of the role it takes. */
  role: string;
  /** Who they are in this server, once they've signed in to Discord. */
  name?: string;
}

/** Something a manager did to a clip. The rules make sure it's true. */
export interface Change {
  clipId: string;
  action: 'added' | 'edited' | 'deleted';
  /** The clip's name afterwards, or what it was called when deleted. */
  name: string;
  /** What it was called before, if it was renamed. */
  was?: string;
  emoji?: true;
  audio?: true;
  by: string;
  at: number;
}

export interface Play {
  name: string;
  /** Missing if the bot doesn't know who it was. */
  by?: string;
  /** Missing if not everyone can see the channel. */
  channel?: string;
  at: number;
}

/** One of the server's clips, or a sound on MyInstants. */
export type Playable = { clipId: string } | { instant: string; name: string };

export interface NewAudio {
  base64: string;
  seconds: number;
  size: number;
}

// The fallback, long polling, loads scripts from hosts Discord blocks.
forceWebSockets();

const app = initializeApp({
  apiKey: BUILD.apiKey,
  projectId: BUILD.projectId,
  appId: BUILD.appId,
  databaseURL: BUILD.databaseUrl,
});
const auth = initializeAuth(app, {
  persistence: [indexedDBLocalPersistence, browserLocalPersistence, inMemoryPersistence],
});
const database = getDatabase(app);
if (BUILD.emulators) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  connectDatabaseEmulator(database, '127.0.0.1', 9000);
}

export async function signIn(): Promise<void> {
  await auth.authStateReady();
  try {
    await auth.currentUser?.getIdToken();
  } catch (err) {
    if ((err as { code?: string }).code === 'auth/network-request-failed') throw err;
    // Remembered from before, but Firebase no longer knows it. Nothing would load with it.
    await signOut(auth);
  }
  if (!auth.currentUser) await signInAnonymously(auth);
}

export function watchConnection(onChange: (connected: boolean) => void): void {
  onValue(ref(database, '.info/connected'), (snapshot) => onChange(snapshot.val() === true));
}

export function watchClips(guildId: string, onChange: (clips: Clip[]) => void, onError: (err: Error) => void): void {
  onValue(
    ref(database, `clips/${guildId}`),
    (snapshot) => {
      const clips = Object.entries((snapshot.val() ?? {}) as Record<string, Omit<Clip, 'id'>>);
      onChange(
        clips
          .map(([id, clip]) => ({ ...clip, id }))
          .sort((a, b) => {
            const [first, second] = [a.order ?? Number.MAX_VALUE, b.order ?? Number.MAX_VALUE];
            return first - second || a.name.localeCompare(b.name, undefined, { numeric: true });
          })
      );
    },
    onError
  );
}

/** A change goes in the list of changes in the same write, or the rules refuse it. */
function logChange(guildId: string, change: Omit<Change, 'at'>): Record<string, unknown> {
  const id = push(ref(database, `changes/${guildId}`)).key;
  return {
    [`changes/${guildId}/${id}`]: { ...change, at: serverTimestamp() },
    [`lastChange/${guildId}/${auth.currentUser?.uid}`]: id,
  };
}

/** Adds a clip, or changes one. A clip and its audio are written together, so there's never one without the other. */
export async function saveClip(
  guildId: string,
  before: Clip | null,
  changes: { name: string; emoji: string | null; order?: number },
  audio: NewAudio | null,
  by: string
): Promise<void> {
  const id = before?.id ?? (push(ref(database, `clips/${guildId}`)).key as string);
  const renamed = before !== null && before.name !== changes.name;
  const newEmoji = before !== null && (before.emoji ?? null) !== changes.emoji;
  if (before && !renamed && !newEmoji && !audio) return;
  const clip = `clips/${guildId}/${id}`;
  await update(ref(database), {
    [`${clip}/name`]: changes.name,
    [`${clip}/emoji`]: changes.emoji,
    ...(changes.order !== undefined && { [`${clip}/order`]: changes.order }),
    ...(audio && {
      [`${clip}/seconds`]: audio.seconds,
      [`${clip}/size`]: audio.size,
      [`${clip}/addedAt`]: serverTimestamp(),
      [`audio/${guildId}/${id}`]: audio.base64,
    }),
    ...logChange(guildId, {
      clipId: id,
      action: before ? 'edited' : 'added',
      name: changes.name,
      ...(renamed && { was: before.name }),
      ...(newEmoji && { emoji: true }),
      ...(before && audio && { audio: true }),
      by,
    }),
  });
}

/** Saves the clips' positions, writing only the ones that moved. */
export async function saveOrder(guildId: string, clips: Clip[]): Promise<void> {
  const moved = clips.flatMap((clip, index) =>
    clip.order === index ? [] : [[`clips/${guildId}/${clip.id}/order`, index] as const]
  );
  if (moved.length > 0) await update(ref(database), Object.fromEntries(moved));
}

export async function deleteClip(guildId: string, { id, name }: Clip, by: string): Promise<void> {
  await update(ref(database), {
    [`clips/${guildId}/${id}`]: null,
    [`audio/${guildId}/${id}`]: null,
    ...logChange(guildId, { clipId: id, action: 'deleted', name, by }),
  });
}

/** Watches the newest entries of a list, newest first. Returns how to stop. */
function watchNewest<T>(
  path: string,
  count: number,
  onChange: (entries: T[]) => void,
  onError: (err: Error) => void
): () => void {
  return onValue(
    query(ref(database, path), limitToLast(count)),
    (snapshot) => onChange(Object.values((snapshot.val() ?? {}) as Record<string, T>).reverse()),
    onError
  );
}

export const watchPlays = (guildId: string, onChange: (plays: Play[]) => void, onError: (err: Error) => void) =>
  watchNewest(`history/${guildId}`, 100, onChange, onError);

export const watchChanges = (guildId: string, onChange: (changes: Change[]) => void, onError: (err: Error) => void) =>
  watchNewest(`changes/${guildId}`, 100, onChange, onError);

/** What was done to one clip, newest first. */
export async function getChanges(guildId: string, clipId: string): Promise<Change[]> {
  const found = query(ref(database, `changes/${guildId}`), orderByChild('clipId'), equalTo(clipId));
  return Object.values(((await get(found)).val() ?? {}) as Record<string, Change>).sort((a, b) => b.at - a.at);
}

/** The Discord user the bot linked this sign-in to. */
export function watchUserId(onChange: (userId: string | null) => void): void {
  onValue(ref(database, `links/${auth.currentUser?.uid}`), (snapshot) => onChange(snapshot.val()));
}

export function watchFavourites(userId: string, guildId: string, onChange: (clipIds: Set<string>) => void): () => void {
  return onValue(ref(database, `favourites/${userId}/${guildId}`), (snapshot) =>
    onChange(new Set(Object.keys(snapshot.val() ?? {})))
  );
}

export async function setFavourite(userId: string, guildId: string, clipId: string, on: boolean): Promise<void> {
  await set(ref(database, `favourites/${userId}/${guildId}/${clipId}`), on || null);
}

const toKey = (file: string) => file.replaceAll('.', ',');
const fromKey = (key: string) => key.replaceAll(',', '.');

/** This person's favourites on MyInstants, newest first. */
export function watchInstantFavourites(userId: string, onChange: (instants: Instant[]) => void): () => void {
  return onValue(ref(database, `instantFavourites/${userId}`), (snapshot) => {
    const saved = Object.entries((snapshot.val() ?? {}) as Record<string, { name: string; color: string; at: number }>);
    onChange(
      saved.sort(([, a], [, b]) => b.at - a.at).map(([key, { name, color }]) => ({ file: fromKey(key), name, color }))
    );
  });
}

export async function setInstantFavourite(userId: string, { file, name, color }: Instant, on: boolean): Promise<void> {
  await set(ref(database, `instantFavourites/${userId}/${toKey(file)}`), on ? { name, color, at: serverTimestamp() } : null);
}

export async function getAudio(guildId: string, clipId: string): Promise<string> {
  const base64: unknown = (await get(ref(database, `audio/${guildId}/${clipId}`))).val();
  if (typeof base64 !== 'string') throw new Error('That clip no longer exists.');
  return base64;
}

export function watchAccess(guildId: string, onChange: (access: Access | null) => void): void {
  onValue(ref(database, `access/${guildId}/${auth.currentUser?.uid}`), (snapshot) => onChange(snapshot.val()));
}

/** Asks the bot whether this person may change sounds. A sign-in code tells it who they are. */
export async function requestAccess(guildId: string, code?: string): Promise<void> {
  await set(ref(database, `checks/${guildId}/${auth.currentUser?.uid}`), {
    at: serverTimestamp(),
    ...(code && { code }),
  });
}

const ERRORS_WATCHED_MS = 90_000;

/**
 * Asks the bot to play a sound. The bot removes the request when it picks it up,
 * and puts an error in its place if it then can't play it.
 */
export async function requestPlay(
  guildId: string,
  channelId: string,
  what: Playable,
  on: { pickedUp: () => void; failed: (message: string) => void }
): Promise<void> {
  const request = push(ref(database, `plays/${guildId}`));
  await update(request, { ...what, channelId, at: serverTimestamp(), uid: auth.currentUser?.uid });

  const timer = setTimeout(() => stop(), ERRORS_WATCHED_MS);
  const stop = onValue(
    request,
    (snapshot) => {
      if (!snapshot.exists()) {
        on.pickedUp();
        return;
      }
      const error: unknown = snapshot.child('error').val();
      if (typeof error !== 'string') return;
      on.failed(error);
      clearTimeout(timer);
      // Not yet assigned if the answer was already here when this began.
      queueMicrotask(() => stop());
    },
    (err) => on.failed(err.message)
  );
}
