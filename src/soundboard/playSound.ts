import type { GuildMember, VoiceBasedChannel } from 'discord.js';
import type { Database } from 'firebase-admin/database';
import { PlaybackError, playInChannel } from '../voice/channelVisits';
import { loadClip, loadInstant } from './clipCache';
import { recordPlay } from './playHistory';

/** One of the server's clips, or a sound on MyInstants. */
export type Playable = { clipId: string } | { instant: string; name: string };

/**
 * Plays a sound in a channel and adds it to the history. Resolves once it has
 * started. `findPlayer` says who asked for it, if that's known.
 */
export async function playSound(
  database: Database,
  channel: VoiceBasedChannel,
  what: Playable,
  findPlayer: () => Promise<GuildMember | null>
): Promise<void> {
  const guildId = channel.guild.id;
  const loading = 'instant' in what ? loadInstant(what.instant) : loadClip(guildId, what.clipId);
  const sound = loading.catch((err) => {
    console.error(`Could not load soundboard clip ${'instant' in what ? what.instant : what.clipId} in guild ${guildId}:`, err);
    throw new PlaybackError("That clip couldn't be loaded.");
  });
  await playInChannel(channel, sound);
  recordPlay(database, channel, what, findPlayer).catch((err) => {
    console.error(`Could not record a soundboard play in guild ${guildId}:`, err);
  });
}

/** What to tell whoever pressed it. Anything unexpected goes in the log. */
export function explainFailure(err: unknown, guildId: string): string {
  if (err instanceof PlaybackError) return err.message;
  console.error(`Soundboard play failed in guild ${guildId}:`, err);
  return 'Something went wrong while playing that clip.';
}
