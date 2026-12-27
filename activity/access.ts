import type { DiscordSDK } from '@discord/embedded-app-sdk';
import * as firebase from './firebase';
import type { Access } from './firebase';

// Who this person is and whether they may change sounds. The bot decides, from
// their Discord sign-in and role in the server, and the database enforces it. Its
// answer lasts 5 minutes.

const ANSWER_TIMEOUT_MS = 12_000;
const RECHECK_MS = 2 * 60_000;
const STALE_MS = 4 * 60_000;
const DECLINED_KEY = 'declined-sign-in';

let guildId = '';
let sdk: DiscordSDK | null = null;
let access: Access | null = null;
let answeredAt = 0;
let checking: Promise<Access> | null = null;
let signingIn: Promise<Access> | null = null;
let onAnswer: ((answer: Access) => void) | null = null;

let watchStarted: () => void;
/** Resolves once what's there from before has loaded, so it isn't taken for a new answer. */
const watching = new Promise<void>((resolve) => { watchStarted = resolve; });

export const canEdit = () => access?.canEdit === true;

export function startAccess(
  place: { guildId: string; sdk: DiscordSDK | null },
  onChange: (canEdit: boolean) => void
): void {
  ({ guildId, sdk } = place);
  let isFirst = true;
  firebase.watchAccess(guildId, (next) => {
    const wasFirst = isFirst;
    isFirst = false;
    const lost = access !== null && next === null;
    access = next;
    if (next && !wasFirst) {
      answeredAt = Date.now();
      onAnswer?.(next);
    }
    watchStarted();
    onChange(canEdit());
    // On opening, or when the bot restarted and forgot its answers.
    if (wasFirst) introduce().catch(() => {});
    else if (lost) recheck();
  });
  setInterval(() => {
    if (canEdit() && !document.hidden) recheck();
  }, RECHECK_MS);
}

/** Signs in on opening, so plays have a name to them. Someone who said no is only asked again when it's needed. */
async function introduce(): Promise<void> {
  const answer = await check();
  if (answer.reason === 'sign-in' && !hasDeclined()) await signIn();
}

/** Asks again without bothering anyone if it fails. */
function recheck(): void {
  check().catch(() => {});
}

function check(code?: string): Promise<Access> {
  if (checking && !code) return checking;
  // One at a time, because an answer doesn't say which question it's for.
  const previous = checking?.catch(() => {});
  const asking: Promise<Access> = Promise.all([watching, previous])
    .then(() => ask(code))
    .finally(() => {
      if (checking === asking) checking = null;
    });
  checking = asking;
  return asking;
}

function ask(code?: string): Promise<Access> {
  return new Promise<Access>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("The bot isn't answering, so it can't check your role. It may be offline.")),
      ANSWER_TIMEOUT_MS
    );
    onAnswer = (answer) => {
      clearTimeout(timer);
      resolve(answer);
    };
    firebase.requestAccess(guildId, code).catch((err) => {
      clearTimeout(timer);
      reject(err);
    });
  }).finally(() => { onAnswer = null; });
}

function signIn(): Promise<Access> {
  signingIn ??= getCode()
    .then(check)
    .finally(() => { signingIn = null; });
  return signingIn;
}

// Storage can be blocked, which only means being asked again.
function hasDeclined(): boolean {
  try {
    return localStorage.getItem(DECLINED_KEY) !== null;
  } catch {
    return false;
  }
}

function setDeclined(declined: boolean): void {
  try {
    if (declined) localStorage.setItem(DECLINED_KEY, '1');
    else localStorage.removeItem(DECLINED_KEY);
  } catch {}
}

async function getCode(): Promise<string> {
  // Local testing, where there's no Discord to sign in to.
  if (!sdk) return new URLSearchParams(location.search).get('code') ?? '';
  try {
    const { code } = await sdk.commands.authorize({
      client_id: BUILD.clientId,
      response_type: 'code',
      state: '',
      prompt: 'none',
      scope: ['identify'],
    });
    setDeclined(false);
    return code;
  } catch (err) {
    console.error('Discord sign-in failed:', err);
    setDeclined(true);
    throw new Error("This needs you to sign in with Discord, and that didn't finish.");
  }
}

function explain({ reason, role }: Access): string {
  switch (reason) {
    case 'role':
      return `You need the ${role} role to change sounds. Ask someone who runs this server.`;
    case 'no-role':
      return `This server has no ${role} role yet. An admin can create it with /soundboard-role.`;
    case 'not-set-up':
      return "The bot isn't set up to sign people in yet. Whoever runs it needs to add its client secret.";
    default:
      return "The bot couldn't check your role. Please try again.";
  }
}

const isFresh = () => Date.now() - answeredAt < STALE_MS;

async function askAgain(): Promise<Access> {
  const answer = await check();
  return answer.reason === 'sign-in' ? signIn() : answer;
}

/**
 * Makes sure this person may change sounds, signing them in to Discord if
 * needed. Returns the name their changes go under. Throws if they may not.
 */
export async function requireAccess(): Promise<string> {
  const answer = access?.canEdit && isFresh() ? access : await askAgain();
  if (!answer.canEdit || !answer.name) throw new Error(explain(answer));
  return answer.name;
}

/** Makes sure the bot knows who this person is. Throws if it can't find out. */
export async function requireMember(): Promise<void> {
  const answer = access?.name && isFresh() ? access : await askAgain();
  if (answer.name) return;
  throw new Error(answer.reason === 'not-set-up' ? explain(answer) : "The bot couldn't tell who you are. Please try again.");
}
