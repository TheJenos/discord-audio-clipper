// Plays sounds on this device only. Decoded with Web Audio rather than an
// <audio> element, which would need a media URL that Discord's content
// security policy allows.

let context: AudioContext | undefined;
let current: { key: string; source?: AudioBufferSourceNode; onEnd: () => void } | null = null;

function getContext(): AudioContext {
  context ??= new AudioContext();
  return context;
}

export function decode(encoded: ArrayBuffer): Promise<AudioBuffer> {
  return getContext().decodeAudioData(encoded);
}

export const isPlaying = (key: string) => current?.key === key;

export function stop(): void {
  const playing = current;
  current = null;
  playing?.source?.stop();
  playing?.onEnd();
}

/** Plays a sound, stopping any other. `onEnd` runs when it finishes, is stopped or fails. */
export async function play(key: string, getAudio: () => Promise<ArrayBuffer>, onEnd: () => void): Promise<void> {
  stop();
  const playing: NonNullable<typeof current> = { key, onEnd };
  current = playing;
  try {
    await getContext().resume();
    const buffer = await decode(await getAudio());
    if (current !== playing) return;

    playing.source = getContext().createBufferSource();
    playing.source.buffer = buffer;
    playing.source.connect(getContext().destination);
    playing.source.onended = () => {
      if (current === playing) stop();
    };
    playing.source.start();
  } catch (err) {
    if (current === playing) stop();
    throw err;
  }
}
