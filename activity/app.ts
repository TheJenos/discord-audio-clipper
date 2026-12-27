import './proxy';
import { DiscordSDK } from '@discord/embedded-app-sdk';
import * as firebase from './firebase';
import type { Clip } from './firebase';

// The same limits as database.rules.json.
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SECONDS = 60;
const MAX_NAME_LENGTH = 60;

const CONNECT_TIMEOUT_MS = 15_000;
const BOT_TIMEOUT_MS = 5000;
const CONFIRM_DELETE_MS = 4000;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = element<HTMLFormElement>('upload');
const drop = element('drop');
const fileInput = element<HTMLInputElement>('file');
const fileLabel = element('file-label');
const nameInput = element<HTMLInputElement>('name');
const submitButton = element<HTMLButtonElement>('submit');
const statusLine = element('status');
const clipList = element('clips');

let guildId = '';
let channelId = '';
let clips: Clip[] | null = null;
let connected = false;
let confirmingDelete: string | null = null;
let confirmTimer: number | undefined;
let previewing: { id: string; source?: AudioBufferSourceNode } | null = null;
let audioContext: AudioContext | undefined;
/** How many presses of each clip the bot hasn't picked up yet. */
const sending = new Map<string, number>();
/** Audio already fetched for a preview, so repeating it doesn't use up the free download quota. */
const previewAudio = new Map<string, string>();

function setStatus(message: string, isError = false): void {
  statusLine.textContent = message;
  statusLine.classList.toggle('error', isError);
}

/** What the status line says when nothing in particular is going on. */
function showIdleStatus(): void {
  if (!connected) setStatus('Reconnecting…');
  else setStatus(clips?.length === 0 ? 'No clips yet. Upload the first one.' : '');
}

function errorMessage(err: unknown): string {
  const code = (err as { code?: string } | null)?.code ?? '';
  if (/permission.denied/i.test(code)) return 'The soundboard refused that. Reopen it and try again.';
  if (code.startsWith('auth/')) return `Couldn't sign in to the soundboard (${code}).`;
  return err instanceof Error ? err.message : 'Something went wrong. Please try again.';
}

/** Runs something the user asked for, showing the reason if it fails. */
async function attempt(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err) {
    setStatus(errorMessage(err), true);
  }
}

/** Firebase holds writes until it's back online, but a sound shouldn't play a minute late. */
function requireConnection(): void {
  if (!connected) throw new Error("You're offline. Try again when the soundboard has reconnected.");
}

function formatSeconds(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

function makeButton(label: string, ariaLabel: string, key: string, onClick: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  button.setAttribute('aria-label', ariaLabel);
  button.dataset.key = key;
  button.addEventListener('click', onClick);
  return button;
}

function render(): void {
  const focusedKey = (document.activeElement as HTMLElement | null)?.dataset.key;

  clipList.replaceChildren(
    ...(clips ?? []).map((clip) => {
      const isSending = sending.has(clip.id);
      const item = document.createElement('li');
      item.classList.toggle('sending', isSending);

      const play = makeButton('', `Play ${clip.name} in voice`, `play:${clip.id}`, () => void playInVoice(clip));
      play.className = 'play';
      const title = document.createElement('span');
      title.textContent = clip.name;
      const detail = document.createElement('small');
      detail.textContent = isSending ? 'Sending…' : formatSeconds(clip.seconds);
      play.append(title, detail);

      const isPreviewing = previewing?.id === clip.id;
      const preview = makeButton(
        isPreviewing ? 'Stop preview' : 'Preview',
        `${isPreviewing ? 'Stop previewing' : 'Preview'} ${clip.name} just for you`,
        `preview:${clip.id}`,
        () => void togglePreview(clip)
      );

      const isConfirming = confirmingDelete === clip.id;
      const remove = makeButton(
        isConfirming ? 'Confirm delete' : 'Delete',
        `${isConfirming ? 'Confirm deleting' : 'Delete'} ${clip.name}`,
        `delete:${clip.id}`,
        () => void deleteClip(clip)
      );
      remove.classList.toggle('confirm', isConfirming);

      const actions = document.createElement('div');
      actions.className = 'actions';
      actions.append(preview, remove);
      item.append(play, actions);
      return item;
    })
  );

  if (focusedKey) {
    [...clipList.querySelectorAll<HTMLElement>('[data-key]')].find((node) => node.dataset.key === focusedKey)?.focus();
  }
}

async function playInVoice(clip: Clip): Promise<void> {
  await attempt(async () => {
    requireConnection();
    sending.set(clip.id, (sending.get(clip.id) ?? 0) + 1);
    render();

    let answered = false;
    const settle = () => {
      if (answered) return false;
      answered = true;
      clearTimeout(timer);
      const left = (sending.get(clip.id) ?? 1) - 1;
      if (left > 0) sending.set(clip.id, left);
      else sending.delete(clip.id);
      render();
      return true;
    };
    const timer = setTimeout(() => {
      if (settle()) setStatus("The bot isn't answering. It may be offline.", true);
    }, BOT_TIMEOUT_MS);

    try {
      await firebase.requestPlay(guildId, channelId, clip.id, {
        pickedUp: () => {
          if (settle()) showIdleStatus();
        },
        failed: (message) => {
          settle();
          setStatus(message, true);
        },
      });
    } catch (err) {
      settle();
      throw err;
    }
  });
}

function stopPreview(): void {
  const current = previewing;
  previewing = null;
  current?.source?.stop();
}

function getAudioContext(): AudioContext {
  audioContext ??= new AudioContext();
  return audioContext;
}

async function togglePreview(clip: Clip): Promise<void> {
  const wasPreviewing = previewing?.id === clip.id;
  stopPreview();
  if (wasPreviewing) {
    render();
    return;
  }

  const current: NonNullable<typeof previewing> = { id: clip.id };
  previewing = current;
  render();
  await attempt(async () => {
    try {
      // Decoded with Web Audio rather than an <audio> element, which would
      // need a media URL that Discord's content security policy allows.
      const context = getAudioContext();
      await context.resume();
      let base64 = previewAudio.get(clip.id);
      if (!base64) {
        requireConnection();
        base64 = await firebase.getAudio(guildId, clip.id);
        previewAudio.set(clip.id, base64);
      }
      const buffer = await context.decodeAudioData(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)).buffer);
      if (previewing !== current) return;

      const source = context.createBufferSource();
      source.buffer = buffer;
      source.connect(context.destination);
      source.onended = () => {
        if (previewing !== current) return;
        previewing = null;
        render();
      };
      current.source = source;
      source.start();
    } catch (err) {
      if (previewing === current) {
        previewing = null;
        render();
      }
      throw err;
    }
  });
}

async function deleteClip(clip: Clip): Promise<void> {
  clearTimeout(confirmTimer);
  if (confirmingDelete !== clip.id) {
    confirmingDelete = clip.id;
    confirmTimer = setTimeout(() => {
      confirmingDelete = null;
      render();
    }, CONFIRM_DELETE_MS);
    render();
    return;
  }
  confirmingDelete = null;
  render();
  await attempt(async () => {
    requireConnection();
    if (previewing?.id === clip.id) stopPreview();
    await firebase.deleteClip(guildId, clip.id);
    previewAudio.delete(clip.id);
    setStatus(`Deleted ${clip.name}.`);
  });
}

function checkFileSize(file: File): void {
  if (file.size > MAX_FILE_BYTES) throw new Error('That file is too large. The most is 2 MB.');
}

function showChosenFile(): void {
  const file = fileInput.files?.[0];
  fileLabel.textContent = file ? file.name : 'Choose an audio file or drop it here';
  if (!file) return;
  if (!nameInput.value.trim()) {
    nameInput.value = file.name.replace(/\.[^.]+$/, '').slice(0, MAX_NAME_LENGTH);
  }
  void attempt(async () => {
    checkFileSize(file);
    showIdleStatus();
  });
}

function toBase64(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error("That file couldn't be read."));
    reader.readAsDataURL(file);
  });
}

async function measureSeconds(file: File): Promise<number> {
  let seconds: number;
  try {
    seconds = (await getAudioContext().decodeAudioData(await file.arrayBuffer())).duration;
  } catch {
    throw new Error("That file isn't audio this soundboard can play.");
  }
  if (!(seconds > 0)) throw new Error('That file has no sound in it.');
  if (seconds > MAX_SECONDS) throw new Error(`That clip is ${formatSeconds(seconds)} long. The most is 60 seconds.`);
  return seconds;
}

async function upload(): Promise<void> {
  const file = fileInput.files?.[0];
  if (!file) return;

  submitButton.disabled = true;
  await attempt(async () => {
    checkFileSize(file);
    requireConnection();
    const name = nameInput.value.trim();
    if (!name) throw new Error('Give the clip a name.');
    if (clips?.some((clip) => clip.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`There's already a clip called ${name}.`);
    }

    setStatus('Uploading…');
    const seconds = await measureSeconds(file);
    await firebase.addClip(guildId, { name, seconds, size: file.size }, await toBase64(file));
    form.reset();
    showChosenFile();
    setStatus(`Added ${name}.`);
  });
  submitButton.disabled = false;
}

function listen(): void {
  fileInput.addEventListener('change', showChosenFile);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void upload();
  });

  for (const type of ['dragover', 'dragleave', 'drop']) {
    document.addEventListener(type, (event) => {
      event.preventDefault();
      drop.classList.toggle('over', type === 'dragover');
    });
  }
  document.addEventListener('drop', (event) => {
    if (!event.dataTransfer?.files.length) return;
    fileInput.files = event.dataTransfer.files;
    showChosenFile();
  });
}

async function locate(): Promise<{ guildId: string | null; channelId: string | null }> {
  const query = new URLSearchParams(location.search);
  if (BUILD.emulators) return { guildId: query.get('guild'), channelId: query.get('channel') };
  if (!query.has('frame_id')) {
    throw new Error('Open this from Discord: use /soundboard, or the Activities menu in a voice channel.');
  }
  const sdk = new DiscordSDK(BUILD.clientId);
  await sdk.ready();
  return sdk;
}

async function start(): Promise<void> {
  const place = await locate();
  if (!place.guildId || !place.channelId) throw new Error('Open the soundboard from a voice channel in a server.');
  ({ guildId, channelId } = place as { guildId: string; channelId: string });

  const timer = setTimeout(() => {
    if (!clips) setStatus("Still connecting. The soundboard's database can't be reached yet.", true);
  }, CONNECT_TIMEOUT_MS);

  await firebase.signIn();
  listen();
  firebase.watchConnection((isConnected) => {
    if (connected === isConnected) return;
    connected = isConnected;
    if (clips) showIdleStatus();
  });
  firebase.watchClips(
    guildId,
    (next) => {
      const isFirst = clips === null;
      const wasEmpty = clips?.length === 0;
      clips = next;
      render();
      if (isFirst) {
        clearTimeout(timer);
        form.hidden = false;
      }
      if (isFirst || wasEmpty || next.length === 0) showIdleStatus();
    },
    (err) => setStatus(errorMessage(err), true)
  );
}

void attempt(start);
