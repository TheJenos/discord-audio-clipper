import fs from 'node:fs';
import {
  AudioPlayer,
  AudioPlayerStatus,
  NoSubscriberBehavior,
  PlayerSubscription,
  VoiceConnection,
  createAudioPlayer,
  createAudioResource,
} from '@discordjs/voice';

// The player currently going in each guild, so it can be stopped early.
const activePlayers = new Map<string, AudioPlayer>();

/** Cuts off whatever playSoundFile is playing in this guild, if anything. */
export function stopSound(guildId: string): void {
  activePlayers.get(guildId)?.stop(true);
}

/**
 * Plays an arbitrary audio file (mp3, ogg, wav, ...) into a voice connection.
 * Unlike notifySound.ts's pre-rendered raw PCM chime, soundboard clips are
 * user-uploaded files of unknown format, so this leaves out `inputType` and
 * lets @discordjs/voice's ffmpeg-backed demuxer figure it out.
 *
 * Resolves once playback finishes, so callers can report completion; note a
 * connection can only be subscribed to one player at a time, so playing a
 * second clip while one is still going cuts the first one off.
 */
export function playSoundFile(connection: VoiceConnection, filePath: string): Promise<void> {
  const { guildId } = connection.joinConfig;
  return new Promise((resolve, reject) => {
    let subscription: PlayerSubscription | undefined;
    try {
      const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
      const resource = createAudioResource(fs.createReadStream(filePath));

      subscription = connection.subscribe(player);
      player.play(resource);
      activePlayers.set(guildId, player);

      const cleanup = () => {
        subscription?.unsubscribe();
        if (activePlayers.get(guildId) === player) activePlayers.delete(guildId);
      };
      player.once(AudioPlayerStatus.Idle, () => {
        cleanup();
        resolve();
      });
      player.once('error', (err) => {
        cleanup();
        reject(err);
      });
    } catch (err) {
      subscription?.unsubscribe();
      reject(err as Error);
    }
  });
}
