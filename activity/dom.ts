export const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const toast = element('toast');
let toastTimer: number | undefined;

/** Shows a message for a few seconds. */
export function showToast(message: string, isError = false): void {
  clearTimeout(toastTimer);
  toast.textContent = message;
  toast.classList.toggle('error', isError);
  toast.hidden = false;
  toastTimer = setTimeout(() => { toast.hidden = true; }, isError ? 7000 : 3500);
}

export function errorMessage(err: unknown): string {
  const { code = '', message = '' } = (err ?? {}) as { code?: string; message?: string };
  if (/permission.denied/i.test(`${code} ${message}`)) return "That wasn't allowed. Your access may have changed.";
  if (code.startsWith('auth/')) return `Couldn't sign in to the soundboard (${code}).`;
  return err instanceof Error ? message : 'Something went wrong. Please try again.';
}

/** Runs something the user asked for, showing the reason if it fails. */
export async function attempt(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err) {
    showToast(errorMessage(err), true);
  }
}

export function formatSeconds(seconds: number): string {
  const whole = Math.max(1, Math.round(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
}

/** For matching what someone types, whatever the capitals and accents. */
export function simplify(text: string): string {
  return text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase().trim();
}
