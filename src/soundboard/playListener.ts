import type { Client, Guild } from 'discord.js';
import type { DataSnapshot, Database } from 'firebase-admin/database';
import { PlaybackError, playInChannel } from '../voice/channelVisits';
import { warmUpEncoder } from '../voice/mixPlayer';
import { loadClip, loadInstant, startSweeping, unwatchClips, watchClips } from './clipCache';
import { startAccessListener } from './accessListener';
import { getSoundboardDatabase } from './firebase';
import { forEachGuild } from './forEachGuild';
import { isInstantFile } from './instants';
import { recordPlay, startTrimmingHistory } from './playHistory';

// Listens for the Activity's play requests at plays/<guildId> and plays them.
// A request disappears when it has been picked up, which is how the Activity
// knows the bot is alive. If it then can't be played, the reason is left there
// for a moment.

const MAX_REQUEST_AGE_MS = 15_000;
const ERROR_VISIBLE_MS = 10_000;

interface PlayRequest {
  clipId?: unknown;
  /** Instead of a clip: a sound's file name on MyInstants, and what it's called there. */
  instant?: unknown;
  name?: unknown;
  channelId?: unknown;
  at?: unknown;
  /** The Firebase sign-in of whoever pressed it. The rules make sure it's theirs. */
  uid?: unknown;
  error?: unknown;
}

/** Anyone signed in to Firebase can write requests, so check them against what Discord says. */
function resolveChannel(guild: Guild, channelId: unknown) {
  const channel = typeof channelId === 'string' ? guild.channels.cache.get(channelId) : undefined;
  if (!channel?.isVoiceBased()) throw new PlaybackError('Open the soundboard from a voice channel.');
  if (!channel.members.some((member) => !member.user.bot)) {
    throw new PlaybackError('Join the voice channel to play sounds in it.');
  }
  return channel;
}

export function startPlayListener(client: Client<true>): void {
  const database = getSoundboardDatabase();
  if (!database) {
    console.log('Soundboard is off (set FIREBASE_DATABASE_URL and FIREBASE_SERVICE_ACCOUNT_PATH to enable it).');
    return;
  }
  startSweeping();
  warmUpEncoder();

  let serverTimeOffset = 0;
  database.ref('.info/serverTimeOffset').on('value', (offset) => { serverTimeOffset = offset.val() ?? 0; });

  forEachGuild(client, (guild) => {
    const ref = database.ref(`plays/${guild.id}`);
    const onRequest = (request: DataSnapshot) => {
      void handleRequest(database, guild, request, Date.now() + serverTimeOffset);
    };
    ref.on('child_added', onRequest, (err) => {
      console.error(`Lost the soundboard play requests for guild ${guild.id}:`, err);
    });
    watchClips(guild.id);
    return () => {
      ref.off('child_added', onRequest);
      unwatchClips(guild.id);
    };
  });
  startAccessListener(client, database);
  startTrimmingHistory(client, database);
  console.log('Soundboard is listening for plays from the Activity.');
}

async function handleRequest(database: Database, guild: Guild, request: DataSnapshot, now: number): Promise<void> {
  const { clipId, instant, name, channelId, at, uid, error } = (request.val() ?? {}) as PlayRequest;
  const remove = () =>
    request.ref.remove().catch((err) => console.error(`Could not clear soundboard request ${request.key}:`, err));

  // One of our own error notes, which adding it back brings here again.
  if (error !== undefined) {
    setTimeout(remove, ERROR_VISIBLE_MS);
    return;
  }

  const removed = remove();
  // Left over from while the bot was offline: too late to be wanted.
  if (typeof at !== 'number' || now - at > MAX_REQUEST_AGE_MS) return;

  try {
    const isInstant = isInstantFile(instant) && typeof name === 'string';
    if (!isInstant && typeof clipId !== 'string') throw new PlaybackError('That clip no longer exists.');
    const channel = resolveChannel(guild, channelId);
    const loading = isInstant ? loadInstant(instant) : loadClip(guild.id, clipId as string);
    const sound = loading.catch((err) => {
      console.error(`Could not load soundboard clip ${isInstant ? instant : clipId} in guild ${guild.id}:`, err);
      throw new PlaybackError("That clip couldn't be loaded.");
    });
    await playInChannel(channel, sound);
    recordPlay(database, channel, isInstant ? { instant, name } : { clipId: clipId as string }, uid).catch((err) => {
      console.error(`Could not record a soundboard play in guild ${guild.id}:`, err);
    });
  } catch (err) {
    if (!(err instanceof PlaybackError)) console.error(`Soundboard play failed in guild ${guild.id}:`, err);
    const message = err instanceof PlaybackError ? err.message : 'Something went wrong while playing that clip.';
    await removed;
    await database
      .ref(`plays/${guild.id}/${request.key}`)
      .set({ error: message })
      .catch((writeErr) => console.error('Could not report a soundboard error:', writeErr));
  }
}
