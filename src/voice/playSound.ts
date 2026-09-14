import fs from 'node:fs';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  PlayerSubscription,
  VoiceConnection,
  createAudioPlayer,
  createAudioResource,
} from '@discordjs/voice';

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
  return new Promise((resolve, reject) => {
    let subscription: PlayerSubscription | undefined;
    try {
      const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Stop } });
      const resource = createAudioResource(fs.createReadStream(filePath));

      subscription = connection.subscribe(player);
      player.play(resource);

      const cleanup = () => subscription?.unsubscribe();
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
