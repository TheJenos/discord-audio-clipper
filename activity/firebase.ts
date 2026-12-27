import { initializeApp } from 'firebase/app';
import {
  browserLocalPersistence,
  connectAuthEmulator,
  inMemoryPersistence,
  indexedDBLocalPersistence,
  initializeAuth,
  signInAnonymously,
} from 'firebase/auth';
import {
  connectDatabaseEmulator,
  forceWebSockets,
  get,
  getDatabase,
  onValue,
  push,
  ref,
  serverTimestamp,
  update,
} from 'firebase/database';

export interface Clip {
  id: string;
  name: string;
  seconds: number;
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
          .map(([id, { name, seconds }]) => ({ id, name, seconds }))
          .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
      );
    },
    onError
  );
}

/** Adds the clip and its audio in one write, so there's never one without the other. */
export async function addClip(
  guildId: string,
  clip: { name: string; seconds: number; size: number },
  base64: string
): Promise<void> {
  const id = push(ref(database, `clips/${guildId}`)).key;
  await update(ref(database), {
    [`clips/${guildId}/${id}`]: { ...clip, addedAt: serverTimestamp() },
    [`audio/${guildId}/${id}`]: base64,
  });
}

export async function deleteClip(guildId: string, clipId: string): Promise<void> {
  await update(ref(database), { [`clips/${guildId}/${clipId}`]: null, [`audio/${guildId}/${clipId}`]: null });
}

export async function getAudio(guildId: string, clipId: string): Promise<string> {
  const base64: unknown = (await get(ref(database, `audio/${guildId}/${clipId}`))).val();
  if (typeof base64 !== 'string') throw new Error('That clip no longer exists.');
  return base64;
}

const ERRORS_WATCHED_MS = 90_000;

/**
 * Asks the bot to play a clip. The bot removes the request when it picks it up,
 * and puts an error in its place if it then can't play it.
 */
export async function requestPlay(
  guildId: string,
  channelId: string,
  clipId: string,
  on: { pickedUp: () => void; failed: (message: string) => void }
): Promise<void> {
  const request = push(ref(database, `plays/${guildId}`));
  await update(request, { clipId, channelId, at: serverTimestamp() });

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
