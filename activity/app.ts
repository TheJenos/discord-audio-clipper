import { DiscordSDK } from '@discord/embedded-app-sdk';

interface Clip {
  name: string;
  displayName: string;
  seconds: number | null;
}
interface Board {
  clips: Clip[];
  playing: string | null;
}
interface Config {
  clientId: string;
  maxNameLength: number;
  maxFileSizeBytes: number;
  maxFileSizeLabel: string;
  maxSeconds: number;
}

const POLL_MS = 3000;
const CONFIRM_DELETE_MS = 4000;

const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = element<HTMLFormElement>('upload');
const drop = element('drop');
const fileInput = element<HTMLInputElement>('file');
const fileLabel = element('file-label');
const nameInput = element<HTMLInputElement>('name');
const submitButton = element<HTMLButtonElement>('submit');
const stopButton = element<HTMLButtonElement>('stop');
const statusLine = element('status');
const clipList = element('clips');

let config: Config;
let sdk: DiscordSDK;
let token = '';
let board: Board = { clips: [], playing: null };
let confirmingDelete: string | null = null;
let confirmTimer: number | undefined;
let previewing: { name: string; source?: AudioBufferSourceNode } | null = null;
let audioContext: AudioContext | undefined;

function setStatus(message: string, isError = false): void {
  statusLine.textContent = message;
  statusLine.classList.toggle('error', isError);
}

function errorMessage(err: unknown): string {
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

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  let response: Response;
  try {
    response = await fetch(path, { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } });
  } catch {
    throw new Error("Can't reach the bot. It may be offline.");
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => null)) as { error?: string } | null;
  throw Object.assign(new Error(body?.error ?? `The request failed (${response.status}).`), { status: response.status });
}

async function signIn(): Promise<void> {
  const { code } = await sdk.commands.authorize({
    client_id: config.clientId,
    response_type: 'code',
    state: '',
    prompt: 'none',
    scope: ['identify'],
  });
  const response = await request('/api/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, instanceId: sdk.instanceId }),
  });
  token = ((await response.json()) as { token: string }).token;
}

let signingIn: Promise<void> | null = null;

/** request(), signing in again if the session ran out or the bot restarted. */
async function api(path: string, init?: RequestInit): Promise<Response> {
  try {
    return await request(path, init);
  } catch (err) {
    if ((err as { status?: number }).status !== 401) throw err;
    signingIn ??= signIn().finally(() => { signingIn = null; });
    await signingIn;
    return request(path, init);
  }
}

const withName = (path: string, name: string) => `${path}?name=${encodeURIComponent(name)}`;

function formatSeconds(seconds: number | null): string {
  if (seconds === null) return '';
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
    ...board.clips.map((clip) => {
      const isPlaying = board.playing === clip.name;
      const item = document.createElement('li');
      item.classList.toggle('playing', isPlaying);

      const play = makeButton('', `Play ${clip.displayName} in voice`, `play:${clip.name}`, () => void playInVoice(clip));
      play.className = 'play';
      const title = document.createElement('span');
      title.textContent = clip.displayName;
      const detail = document.createElement('small');
      detail.textContent = isPlaying ? 'Playing in voice' : formatSeconds(clip.seconds) || 'Play in voice';
      play.append(title, detail);

      const isPreviewing = previewing?.name === clip.name;
      const preview = makeButton(
        isPreviewing ? 'Stop preview' : 'Preview',
        `${isPreviewing ? 'Stop previewing' : 'Preview'} ${clip.displayName} just for you`,
        `preview:${clip.name}`,
        () => void togglePreview(clip)
      );

      const isConfirming = confirmingDelete === clip.name;
      const remove = makeButton(
        isConfirming ? 'Confirm delete' : 'Delete',
        `${isConfirming ? 'Confirm deleting' : 'Delete'} ${clip.displayName}`,
        `delete:${clip.name}`,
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
  stopButton.hidden = board.playing === null;

  if (focusedKey) {
    [...clipList.querySelectorAll<HTMLElement>('[data-key]')].find((node) => node.dataset.key === focusedKey)?.focus();
  }
}

async function refresh(): Promise<void> {
  const next = (await (await api('/api/clips')).json()) as Board;
  if (JSON.stringify(next) === JSON.stringify(board)) return;
  board = next;
  render();
}

async function playInVoice(clip: Clip): Promise<void> {
  await attempt(async () => {
    setStatus(`Playing ${clip.displayName}…`);
    await api(withName('/api/play', clip.name), { method: 'POST' });
    setStatus('');
    await refresh();
  });
}

function stopPreview(): void {
  const current = previewing;
  previewing = null;
  current?.source?.stop();
}

async function togglePreview(clip: Clip): Promise<void> {
  const wasPreviewing = previewing?.name === clip.name;
  stopPreview();
  if (wasPreviewing) {
    render();
    return;
  }

  const current: NonNullable<typeof previewing> = { name: clip.name };
  previewing = current;
  render();
  await attempt(async () => {
    try {
      // Decoded with Web Audio rather than an <audio> element, which would
      // need a media URL that Discord's content security policy allows.
      audioContext ??= new AudioContext();
      await audioContext.resume();
      const encoded = await (await api(withName('/api/audio', clip.name))).arrayBuffer();
      const buffer = await audioContext.decodeAudioData(encoded);
      if (previewing !== current) return;

      const source = audioContext.createBufferSource();
      source.buffer = buffer;
      source.connect(audioContext.destination);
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
  if (confirmingDelete !== clip.name) {
    confirmingDelete = clip.name;
    confirmTimer = setTimeout(() => {
      confirmingDelete = null;
      render();
    }, CONFIRM_DELETE_MS);
    render();
    return;
  }
  confirmingDelete = null;
  await attempt(async () => {
    await api(withName('/api/clips', clip.name), { method: 'DELETE' });
    setStatus(`Deleted ${clip.displayName}.`);
    await refresh();
  });
  render();
}

function showChosenFile(): void {
  const file = fileInput.files?.[0];
  fileLabel.textContent = file ? file.name : 'Choose an audio file or drop it here';
  if (!file) return;
  if (file.size > config.maxFileSizeBytes) {
    setStatus(`That file is too large. Max size is ${config.maxFileSizeLabel}.`, true);
    return;
  }
  setStatus('');
  if (!nameInput.value.trim()) {
    nameInput.value = file.name.replace(/\.[^.]+$/, '').slice(0, config.maxNameLength);
  }
}

async function upload(): Promise<void> {
  const file = fileInput.files?.[0];
  if (!file) return;
  if (file.size > config.maxFileSizeBytes) {
    setStatus(`That file is too large. Max size is ${config.maxFileSizeLabel}.`, true);
    return;
  }

  submitButton.disabled = true;
  setStatus('Uploading…');
  await attempt(async () => {
    const response = await api(withName('/api/clips', nameInput.value), {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: file,
    });
    const clip = (await response.json()) as Clip;
    form.reset();
    showChosenFile();
    setStatus(`Added ${clip.displayName}.`);
    await refresh();
  });
  submitButton.disabled = false;
}

function listen(): void {
  fileInput.addEventListener('change', showChosenFile);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void upload();
  });
  stopButton.addEventListener('click', () => {
    void attempt(async () => {
      await api('/api/stop', { method: 'POST' });
      await refresh();
    });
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

async function poll(): Promise<void> {
  if (!document.hidden) {
    // A failed poll isn't worth interrupting anyone for: the next one retries,
    // and anything they click reports its own error.
    await refresh().catch(() => {});
  }
  setTimeout(() => void poll(), POLL_MS);
}

async function start(): Promise<void> {
  config = (await (await request('/api/config')).json()) as Config;
  if (!new URLSearchParams(location.search).has('frame_id')) {
    throw new Error('Open this from Discord: run /soundboard open, or pick it from the Activities menu in a voice channel.');
  }
  sdk = new DiscordSDK(config.clientId);
  await sdk.ready();
  await signIn();

  nameInput.maxLength = config.maxNameLength;
  element('limits').textContent = `Up to ${config.maxFileSizeLabel} and ${config.maxSeconds} seconds`;
  listen();
  await refresh();
  form.hidden = false;
  setStatus(board.clips.length ? '' : 'No clips yet. Upload the first one.');
  setTimeout(() => void poll(), POLL_MS);
}

void attempt(start);
