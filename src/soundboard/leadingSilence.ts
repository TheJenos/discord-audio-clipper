import { CHANNELS, SAMPLE_RATE } from '../voice/ringBuffer';

// Many clips begin with a moment of silence, which feels like the soundboard
// being slow.

// Silence is anything this much quieter than the clip's loudest point (-40dB).
const THRESHOLD = 0.01;
// Kept before the first sound, so a soft attack isn't cut off.
const LEAD_SAMPLES = SAMPLE_RATE / 100;
const BYTES_PER_SAMPLE = 2 * CHANNELS;

/** The same 16-bit PCM without the silence it starts with. Shares its memory. */
export function skipLeadingSilence(pcm: Buffer): Buffer {
  const end = pcm.length - (pcm.length % 2);
  let peak = 0;
  for (let i = 0; i < end; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  if (peak === 0) return pcm;

  let start = 0;
  while (Math.abs(pcm.readInt16LE(start)) <= peak * THRESHOLD) start += 2;
  const sample = Math.floor(start / BYTES_PER_SAMPLE);
  return pcm.subarray(Math.max(0, sample - LEAD_SAMPLES) * BYTES_PER_SAMPLE);
}
