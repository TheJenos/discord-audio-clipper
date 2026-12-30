import { element, errorMessage, formatSeconds, showToast } from './dom';
import { closePicker, openPicker, setUpPicker } from './emojiPicker';
import * as firebase from './firebase';
import type { Clip, NewAudio } from './firebase';
import { describeChange } from './history';
import * as sound from './sound';

// The window for adding a sound, or changing one.

// The same limits as database.rules.json.
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SECONDS = 60;
const MAX_NAME_LENGTH = 60;
const CONFIRM_DELETE_MS = 4000;
const LISTEN_KEY = 'editor';

export const DEFAULT_EMOJI = '🔊';

interface Board {
  guildId: string;
  clips: () => Clip[];
  getAudio: (clip: Clip) => Promise<ArrayBuffer>;
  /** Returns the name changes go under. Throws if this person can't change sounds right now. */
  requireAccess: () => Promise<string>;
}

const dialog = element<HTMLDialogElement>('editor');
const form = element<HTMLFormElement>('editor-form');
const title = element('editor-title');
const emojiButton = element<HTMLButtonElement>('emoji');
const nameInput = element<HTMLInputElement>('name');
const fileInput = element<HTMLInputElement>('file');
const fileLabel = element('file-label');
const fileDetail = element('file-detail');
const listenButton = element<HTMLButtonElement>('listen');
const errorLine = element('editor-error');
const changeLog = element<HTMLDetailsElement>('log');
const changeList = element('log-list');
const removeButton = element<HTMLButtonElement>('remove');
const saveButton = element<HTMLButtonElement>('save');

let board: Board;
let editing: Clip | null = null;
let emoji: string | null = null;
let file: File | null = null;
let busy = false;
let confirmTimer: number | undefined;
let paused = false;

export const isEditorOpen = () => dialog.open;

export function openEditor(clip: Clip | null, chosen?: File, name = ''): void {
  editing = clip;
  emoji = clip?.emoji ?? null;
  title.textContent = clip ? 'Edit sound' : 'Add sound';
  nameInput.value = clip?.name ?? name.slice(0, MAX_NAME_LENGTH).trim();
  removeButton.hidden = !clip;
  setConfirmingDelete(false);
  togglePicker(false);
  showEmoji();
  setFile(chosen ?? null);
  setBusy(false);
  changeLog.hidden = !clip;
  changeLog.open = false;
  dialog.showModal();
  nameInput.focus();
}

async function showChanges(): Promise<void> {
  const clip = editing;
  if (!clip) return;
  const note = (text: string) => {
    const item = document.createElement('li');
    item.textContent = text;
    return item;
  };
  changeList.replaceChildren(note('Loading…'));
  let items: HTMLLIElement[];
  try {
    await board.requireAccess();
    const changes = await firebase.getChanges(board.guildId, clip.id);
    items = changes.map((change) => describeChange(change, true));
    if (changes.at(-1)?.action !== 'added') items.push(note('Older changes aren’t kept'));
  } catch (err) {
    items = [note(errorMessage(err))];
  }
  if (editing === clip) changeList.replaceChildren(...items);
}

export function closeEditor(): void {
  paused = false;
  dialog.close();
}

/** Puts the window away, keeping what's in it for resumeEditor(). */
export function pauseEditor(): void {
  if (!dialog.open) return;
  paused = true;
  dialog.close();
}

export function resumeEditor(): void {
  if (paused) dialog.showModal();
  paused = false;
}

/** A file picked, or dropped anywhere on the page. */
export function setFile(next: File | null): void {
  // Not halfway through saving another one.
  if (busy && (dialog.open || paused)) return;
  if (sound.isPlaying(LISTEN_KEY)) sound.stop();
  file = next;
  fileInput.value = '';
  errorLine.textContent = '';
  if (file) {
    fileLabel.textContent = file.name;
    fileDetail.textContent = 'Choose or drop another to change it';
    if (!nameInput.value.trim()) nameInput.value = file.name.replace(/\.[^.]+$/, '').slice(0, MAX_NAME_LENGTH);
  } else if (editing) {
    fileLabel.textContent = 'Replace the audio';
    fileDetail.textContent = `Now ${formatSeconds(editing.seconds)} long. Up to 2 MB and 60 seconds`;
  } else {
    fileLabel.textContent = 'Choose an audio file or drop it here';
    fileDetail.textContent = 'Up to 2 MB and 60 seconds';
  }
  listenButton.hidden = !file && !editing;
}

function showEmoji(): void {
  emojiButton.textContent = emoji ?? DEFAULT_EMOJI;
  emojiButton.setAttribute('aria-label', emoji ? `Emoji: ${emoji}. Change it` : 'Choose an emoji');
}

function togglePicker(open: boolean): void {
  emojiButton.setAttribute('aria-expanded', String(open));
  if (open) openPicker();
  else closePicker();
}

function setBusy(next: boolean): void {
  busy = next;
  saveButton.disabled = next;
  removeButton.disabled = next;
  saveButton.textContent = next ? 'Saving…' : 'Save';
}

function setConfirmingDelete(confirming: boolean): void {
  clearTimeout(confirmTimer);
  removeButton.classList.toggle('confirm', confirming);
  removeButton.textContent = confirming ? 'Confirm delete' : 'Delete';
  if (confirming) confirmTimer = setTimeout(() => setConfirmingDelete(false), CONFIRM_DELETE_MS);
}

function toBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = reader.result as string;
      resolve(url.slice(url.indexOf(',') + 1));
    };
    reader.onerror = () => reject(new Error("That file couldn't be read."));
    reader.readAsDataURL(blob);
  });
}

async function readAudio(source: File): Promise<NewAudio> {
  if (source.size > MAX_FILE_BYTES) throw new Error('That file is too large. The most is 2 MB.');
  let seconds: number;
  try {
    seconds = (await sound.decode(await source.arrayBuffer())).duration;
  } catch {
    throw new Error("That file isn't audio this soundboard can play.");
  }
  if (!(seconds > 0)) throw new Error('That file has no sound in it.');
  if (seconds > MAX_SECONDS) throw new Error(`That sound is ${formatSeconds(seconds)} long. The most is 60 seconds.`);
  return { base64: await toBase64(source), seconds, size: source.size };
}

/** Runs a change, then closes the window, or says what went wrong and leaves it open. */
async function change(action: () => Promise<string>): Promise<void> {
  if (busy) return;
  setBusy(true);
  errorLine.textContent = '';
  try {
    const done = await action();
    closeEditor();
    showToast(done);
  } catch (err) {
    errorLine.textContent = errorMessage(err);
  }
  setBusy(false);
}

async function save(): Promise<string> {
  const [clip, chosen, picked] = [editing, file, emoji];
  const name = nameInput.value.trim();
  if (!name) throw new Error('Give the sound a name.');
  if (!clip && !chosen) throw new Error('Choose an audio file.');
  const clips = board.clips();
  if (clips.some((other) => other.id !== clip?.id && other.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`There's already a sound called ${name}.`);
  }

  const audio = chosen ? await readAudio(chosen) : null;
  const by = await board.requireAccess();
  // As it is now, in case someone else changed it meanwhile.
  const before = clip ? board.clips().find(({ id }) => id === clip.id) : null;
  if (before === undefined) throw new Error('Someone just deleted this sound.');
  // New sounds go last.
  const order = clip ? undefined : Math.max(clips.length, ...clips.map((other) => (other.order ?? 0) + 1));
  await firebase.saveClip(board.guildId, before, { name, emoji: picked, order }, audio, by);
  return clip ? `Saved ${name}.` : `Added ${name}.`;
}

function toggleListening(): void {
  if (sound.isPlaying(LISTEN_KEY)) {
    sound.stop();
    return;
  }
  const [chosen, clip] = [file, editing];
  sound
    .play(
      LISTEN_KEY,
      () => (chosen ? chosen.arrayBuffer() : board.getAudio(clip as Clip)),
      () => { listenButton.textContent = 'Listen'; }
    )
    .catch(() => { errorLine.textContent = "That couldn't be played."; });
  listenButton.textContent = 'Stop';
}

export function setUpEditor(context: Board): void {
  board = context;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void change(save);
  });
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.[0]) setFile(fileInput.files[0]);
  });
  listenButton.addEventListener('click', toggleListening);
  changeLog.addEventListener('toggle', () => {
    if (changeLog.open) void showChanges();
  });
  element('cancel').addEventListener('click', closeEditor);
  dialog.addEventListener('close', () => {
    if (sound.isPlaying(LISTEN_KEY)) sound.stop();
    setConfirmingDelete(false);
  });

  removeButton.addEventListener('click', () => {
    if (!removeButton.classList.contains('confirm')) {
      setConfirmingDelete(true);
      return;
    }
    setConfirmingDelete(false);
    const clip = editing;
    if (!clip) return;
    void change(async () => {
      const by = await board.requireAccess();
      const current = board.clips().find(({ id }) => id === clip.id);
      if (current) await firebase.deleteClip(board.guildId, current, by);
      return `Deleted ${clip.name}.`;
    });
  });

  emojiButton.addEventListener('click', () => togglePicker(emojiButton.getAttribute('aria-expanded') !== 'true'));
  setUpPicker((picked) => {
    emoji = picked;
    showEmoji();
    togglePicker(false);
    emojiButton.focus();
  });
}
