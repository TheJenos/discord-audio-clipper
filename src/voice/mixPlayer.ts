import { Readable } from 'node:stream';
import {
  AudioPlayer,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnection,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
} from '@discordjs/voice';
import OpusScript from 'opusscript';
import { CHANNELS, SAMPLE_RATE } from './ringBuffer';

const FRAME_SAMPLES = SAMPLE_RATE / 50; // Discord wants one Opus packet per 20ms
const FRAME_VALUES = FRAME_SAMPLES * CHANNELS;
const OPUS_SET_BITRATE = 4002; // libopus control code
const BITRATE = 96_000;
const MAX_SOUNDS = 32;
const PEAK = 32767;
// How much of the way back to full volume the limiter recovers per frame.
const LIMITER_RELEASE = 0.05;

function createEncoder(): OpusScript {
  const encoder = new OpusScript(SAMPLE_RATE, CHANNELS, OpusScript.Application.AUDIO);
  encoder.encoderCTL(OPUS_SET_BITRATE, BITRATE);
  return encoder;
}

/** The first encoder and packet are slow to make. Doing it early keeps that out of the first sound. */
export function warmUpEncoder(): void {
  const encoder = createEncoder();
  encoder.encode(Buffer.alloc(FRAME_VALUES * 2), FRAME_SAMPLES);
  encoder.delete();
}

interface Sound {
  samples: Int16Array;
  position: number;
  finish: () => void;
}

/**
 * Plays any number of sounds at once into one voice connection.
 *
 * A connection only carries a single audio stream, so overlapping sounds are
 * summed here and encoded as one. Frames are produced only when the player
 * asks for the next 20ms, never buffered ahead, so a new sound is audible
 * straight away even while others are playing.
 */
class MixPlayer {
  private readonly player: AudioPlayer;
  // Only held while playing: about 20 encoders and decoders fit in memory at once.
  private encoder: OpusScript | null = null;
  private sounds: Sound[] = [];
  private stream: Readable | null = null;
  private gain = 1;
  private disposed = false;

  constructor(connection: VoiceConnection) {
    // Pausing rides out short reconnects instead of dropping what's playing.
    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Pause } });
    this.player.on('error', (err) => {
      console.error('Voice playback failed:', err);
      this.finishAll();
    });
    connection.subscribe(this.player);
  }

  /** Adds a sound (48kHz/stereo/16-bit PCM) to the mix. Resolves when it ends. */
  play(pcm: Buffer): Promise<void> {
    const length = Math.floor(pcm.length / (2 * CHANNELS)) * CHANNELS;
    if (this.disposed || length === 0) return Promise.resolve();

    // Int16Array needs 2-byte alignment, which pooled Buffers don't promise.
    const samples =
      pcm.byteOffset % 2 === 0
        ? new Int16Array(pcm.buffer, pcm.byteOffset, length)
        : new Int16Array(Uint8Array.from(pcm).buffer, 0, length);

    return new Promise((finish) => {
      this.sounds.push({ samples, position: 0, finish });
      if (this.sounds.length > MAX_SOUNDS) this.sounds.shift()?.finish();
      if (!this.stream) this.start();
    });
  }

  private start(): void {
    this.gain = 1;
    const stream = new Readable({
      objectMode: true,
      highWaterMark: 1,
      read: () => {
        if (this.sounds.length > 0) {
          stream.push(this.nextPacket());
        } else {
          if (this.stream === stream) {
            this.stream = null;
            this.releaseEncoder();
          }
          stream.push(null);
        }
      },
    });
    this.stream = stream;
    this.player.play(createAudioResource(stream, { inputType: StreamType.Opus }));
  }

  private nextPacket(): Buffer {
    const mix = new Int32Array(FRAME_VALUES);
    for (const sound of this.sounds) {
      const count = Math.min(FRAME_VALUES, sound.samples.length - sound.position);
      for (let i = 0; i < count; i++) mix[i] += sound.samples[sound.position + i];
      sound.position += count;
    }

    const ended = this.sounds.filter((sound) => sound.position >= sound.samples.length);
    if (ended.length > 0) {
      this.sounds = this.sounds.filter((sound) => sound.position < sound.samples.length);
      for (const sound of ended) sound.finish();
    }

    // Turn the whole mix down when it would overflow, and ease back up after,
    // rather than clipping individual samples, which distorts.
    let peak = 0;
    for (const value of mix) peak = Math.max(peak, Math.abs(value));
    const recovered = this.gain + (1 - this.gain) * LIMITER_RELEASE;
    this.gain = Math.min(recovered, peak > PEAK ? PEAK / peak : 1);

    const frame = Buffer.alloc(FRAME_VALUES * 2);
    for (let i = 0; i < FRAME_VALUES; i++) frame.writeInt16LE(Math.trunc(mix[i] * this.gain), i * 2);
    this.encoder ??= createEncoder();
    return this.encoder.encode(frame, FRAME_SAMPLES);
  }

  private releaseEncoder(): void {
    this.encoder?.delete();
    this.encoder = null;
  }

  private finishAll(): void {
    const sounds = this.sounds;
    this.sounds = [];
    this.stream = null;
    this.releaseEncoder();
    for (const sound of sounds) sound.finish();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.finishAll();
    this.player.stop(true);
  }
}

const players = new WeakMap<VoiceConnection, MixPlayer>();

/** Mixes a sound into whatever the connection is already playing. Resolves when it ends. */
export function playMixed(connection: VoiceConnection, pcm: Buffer): Promise<void> {
  if (connection.state.status === VoiceConnectionStatus.Destroyed) return Promise.resolve();

  let player = players.get(connection);
  if (!player) {
    const created = new MixPlayer(connection);
    player = created;
    players.set(connection, created);
    connection.on('stateChange', (_old, { status }) => {
      if (status === VoiceConnectionStatus.Destroyed) created.dispose();
    });
  }
  return player.play(pcm);
}
