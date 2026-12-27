import fs from 'node:fs';
import path from 'node:path';
import type { VoiceConnection } from '@discordjs/voice';
import { playMixed } from './mixPlayer';

// A soft two-note chime (overlapping notes, gentle attack, exponential
// decay - deliberately not a sharp two-tone "alert" beep), pre-rendered as
// raw 48kHz/stereo/16-bit PCM - the same format the rest of the pipeline
// already uses (see ringBuffer.ts), so this goes straight into
// the mix (see mixPlayer.ts) with no ffmpeg step at playback time. See docs/GUIDE.md's "Changing the confirmation chime" section to
// regenerate or retune it.
const SOUND_PATH = path.join(process.cwd(), 'assets', 'clip-notify.pcm');

/**
 * Plays a short confirmation chime into the voice channel so people get
 * immediate feedback that "please clip that" was heard, without waiting for the
 * clip itself to be mixed, encoded, and uploaded.
 */
export function playClipNotification(connection: VoiceConnection): void {
  try {
    void playMixed(connection, fs.readFileSync(SOUND_PATH));
  } catch (err) {
    console.error('Failed to play clip notification sound:', err);
  }
}
