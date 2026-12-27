import { canEdit, requireAccess, requireMember } from './access';
import { element, errorMessage } from './dom';
import * as firebase from './firebase';
import type { Change, Play } from './firebase';

// The window showing who played what, and for managers who changed what.

type Tab = 'plays' | 'changes';

const dialog = element<HTMLDialogElement>('history');
const list = element('history-list');
const notice = element('history-notice');
const tabs: Record<Tab, HTMLButtonElement> = { plays: element('tab-plays'), changes: element('tab-changes') };

let guildId = '';
/** Goes up with every tab shown, so a slow answer can't fill a later one. */
let showing = 0;
let stopWatching: () => void = () => {};

const relativeTime = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

function describeTime(at: number): string {
  const minutes = Math.round((at - Date.now()) / 60_000);
  if (minutes >= 0) return 'just now';
  if (minutes > -60) return relativeTime.format(minutes, 'minute');
  if (minutes > -24 * 60) return relativeTime.format(Math.round(minutes / 60), 'hour');
  if (minutes > -7 * 24 * 60) return relativeTime.format(Math.round(minutes / 60 / 24), 'day');
  return new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });
}

const bold = (text: string) => {
  const node = document.createElement('strong');
  node.textContent = text;
  return node;
};

function makeEntry(at: number, ...parts: (string | Node)[]): HTMLLIElement {
  const item = document.createElement('li');
  const text = document.createElement('span');
  text.append(...parts);
  const time = document.createElement('time');
  time.dateTime = new Date(at).toISOString();
  time.title = new Date(at).toLocaleString();
  time.textContent = describeTime(at);
  item.append(text, time);
  return item;
}

function describePlay({ by, name, channel, at }: Play): HTMLLIElement {
  return makeEntry(
    at,
    bold(by ?? 'Someone'),
    ' played ',
    bold(name),
    ' in ',
    channel ? bold(channel) : 'a private channel'
  );
}

/** One line for a change. In a clip's own list there's no need to name it. */
export function describeChange({ action, by, name, was, emoji, audio, at }: Change, inOwnList = false): HTMLLIElement {
  const clip = inOwnList ? 'this sound' : bold(name);
  if (action !== 'edited') return makeEntry(at, bold(by), ` ${action} `, clip);

  const what: (string | Node)[][] = [];
  if (was !== undefined) what.push(['renamed ', bold(was), ' to ', bold(name)]);
  const changed = [audio && 'audio', emoji && 'emoji'].filter(Boolean).join(' and ');
  if (changed) what.push([`changed the ${changed}`, ...(was === undefined && !inOwnList ? [' of ', clip] : [])]);
  return makeEntry(at, bold(by), ' ', ...what.flatMap((parts, index) => (index > 0 ? [' and ', ...parts] : parts)));
}

async function show(tab: Tab): Promise<void> {
  const mine = ++showing;
  stopWatching();
  stopWatching = () => {};
  for (const [name, button] of Object.entries(tabs)) button.setAttribute('aria-pressed', String(name === tab));
  list.replaceChildren();
  notice.textContent = 'Loading…';

  const fill = (items: HTMLLIElement[], empty: string) => {
    if (mine !== showing) return;
    list.replaceChildren(...items);
    notice.textContent = items.length > 0 ? '' : empty;
  };
  const fail = (err: unknown) => {
    if (mine === showing) notice.textContent = errorMessage(err);
  };
  try {
    await (tab === 'plays' ? requireMember() : requireAccess());
    if (mine !== showing) return;
    stopWatching =
      tab === 'plays'
        ? firebase.watchPlays(guildId, (plays) => fill(plays.map(describePlay), 'Nothing played in the last 7 days.'), fail)
        : firebase.watchChanges(
            guildId,
            (changes) => fill(changes.map((change) => describeChange(change)), 'No changes in the last 2 months.'),
            fail
          );
  } catch (err) {
    fail(err);
  }
}

export function closeHistory(): void {
  dialog.close();
}

export function setUpHistory(guild: string): void {
  guildId = guild;
  element('open-history').addEventListener('click', () => {
    element('history-tabs').hidden = !canEdit();
    dialog.showModal();
    void show('plays');
  });
  tabs.plays.addEventListener('click', () => void show('plays'));
  tabs.changes.addEventListener('click', () => void show('changes'));
  element('history-close').addEventListener('click', closeHistory);
  dialog.addEventListener('close', () => {
    showing++;
    stopWatching();
    stopWatching = () => {};
  });
}
