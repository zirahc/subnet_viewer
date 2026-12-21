/**
 * Accounts in the web app: sign-in, sign-up, sign-out, password change and
 * account deletion, plus the offer to bring a guest's browser config into the
 * account after signing in.
 *
 * After each action the result is applied to the store at once, the other
 * tabs are told (AUTH_EPOCH_KEY) and the live connection is reopened: the
 * server reads the session cookie when the stream connects, and the
 * re-bootstrap fills in the unread count and the account info.
 *
 * Errors are the ApiError of the request (authErrorText turns one into a
 * sentence for the form).
 */
import { useSyncExternalStore } from 'react';
import type { AuthResult, ConfigLimits, SignUpRequest } from '../../shared/types';
import { api, ApiError, errorMessage } from './api';
import { configExtras, countsText, hasExtras, mergeExtras } from './configModel';
import type { ConfigExtras } from './configModel';
import { toast } from './notify';
import { applySignedIn, applySignedOut, getState, isSessionLost, readGuestConfig, updateConfig } from './store';
import { announceAuthChange, reconnectNow } from './stream';

function afterAuthChange(): void {
  announceAuthChange();
  reconnectNow();
}

export async function signIn(username: string, password: string): Promise<AuthResult> {
  const result = await api.signIn({ username: username.trim(), password });
  applySignedIn(result.user, result.config);
  afterAuthChange();
  offerGuestMerge(result);
  return result;
}

/** importGuest sends this browser's guest config as the account's starting config. */
export async function signUp(username: string, password: string, opts: { importGuest: boolean }): Promise<AuthResult> {
  const guest = opts.importGuest ? readGuestConfig() : null;
  const body: SignUpRequest = { username: username.trim(), password };
  if (guest) body.config = guest;
  const result = await api.signUp(body);
  dismissMergeOffer();
  applySignedIn(result.user, result.config);
  afterAuthChange();
  return result;
}

/** Ends this session. A session that had already ended counts as signed out. */
export async function signOut(): Promise<void> {
  try {
    await api.signOut();
  } catch (e) {
    if (!isSessionLost(e)) throw e;
  }
  dismissMergeOffer();
  applySignedOut();
  afterAuthChange();
}

/** The server ends the user's other sessions; this one stays signed in. */
export async function changePassword(current: string, next: string): Promise<void> {
  await api.changePassword(current, next);
  afterAuthChange();
}

/** Deletes the account (config, alerts, channels, sessions); this tab continues as a guest. */
export async function deleteAccount(password: string): Promise<void> {
  await api.deleteAccount(password);
  dismissMergeOffer();
  applySignedOut();
  afterAuthChange();
}

// ---------------------------------------------------------------------------
// Form checks (the server's rules, checked before sending)
// ---------------------------------------------------------------------------

export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;
const RESERVED_USERNAMES: ReadonlySet<string> = new Set([
  'admin',
  'administrator',
  'root',
  'system',
  'guest',
  'api',
  'support',
  'moderator',
  'owner',
  'null',
  'undefined',
]);

/** Why the server would refuse `raw` as a new username; null when it looks fine. */
export function usernameProblem(raw: string): string | null {
  const name = raw.trim();
  if (name === '') return 'Choose a username.';
  if (name.length < USERNAME_MIN || name.length > USERNAME_MAX) return `Use ${USERNAME_MIN} to ${USERNAME_MAX} characters.`;
  if (!/^[A-Za-z0-9]/.test(name)) return 'Start with a letter or a digit.';
  if (!/^[A-Za-z0-9_.-]+$/.test(name)) return 'Use only letters, digits, "_", "." and "-".';
  if (RESERVED_USERNAMES.has(name.toLowerCase())) return 'That username is reserved. Choose another.';
  return null;
}

/** Why the server would refuse `password` as a new password for `username`; null when it looks fine. */
export function newPasswordProblem(password: string, username: string, bounds: { minLength: number; maxLength: number }): string | null {
  if (password === '') return 'Choose a password.';
  // String length counts UTF-16 units, like the server and HTML minlength.
  if (password.length < bounds.minLength) return `Use at least ${bounds.minLength} characters.`;
  if (password.length > bounds.maxLength) return `Use at most ${bounds.maxLength} characters.`;
  if (username.trim() !== '' && password.trim().toLowerCase() === username.trim().toLowerCase()) return 'Choose a password that is not your username.';
  return null;
}

// ---------------------------------------------------------------------------
// Error text
// ---------------------------------------------------------------------------

/** "4 minutes", "30 seconds", "2 hours" (rounded up). */
export function waitText(sec: number): string {
  const s = Math.max(1, Math.ceil(sec));
  if (s < 60) return `${s} ${s === 1 ? 'second' : 'seconds'}`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m} ${m === 1 ? 'minute' : 'minutes'}`;
  const h = Math.ceil(m / 60);
  return `${h} ${h === 1 ? 'hour' : 'hours'}`;
}

/** Server messages are lowercase fragments ("username is taken"): capitalize and end them with a period. */
export function sentence(text: string): string {
  const t = text.trim();
  if (!t) return t;
  const cap = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?…]$/.test(cap) ? cap : `${cap}.`;
}

/**
 * A form-ready sentence for a failed account request. 429 names the wait
 * (Retry-After); the Origin check's 403 gets advice. Other 403s are answers
 * ("current password is wrong", "sign-up is closed on this server") and are
 * shown as they are.
 */
export function authErrorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 429) {
      // The server says what was too many; a proxy's bare "429 Too Many Requests" does not.
      const what = /too many/i.test(e.message) && !/^\d{3}\b/.test(e.message) ? sentence(e.message) : 'Too many attempts.';
      return e.retryAfterSec !== null ? `${what} Try again in ${waitText(e.retryAfterSec)}.` : `${what} Try again later.`;
    }
    if (e.status === 403 && /origin|another site/i.test(e.message)) {
      return 'The server refused this request because it came from another site. Reload the page and try again.';
    }
  }
  return sentence(errorMessage(e));
}

/**
 * Which field a server answer is about, so the form can show it there: 400
 * validation messages, 409 "that username is taken" and the 403 of a wrong
 * current password. Anything else (wrong credentials, limits, outages) belongs
 * to the whole form.
 */
export function authErrorField(e: unknown): 'username' | 'password' | null {
  if (!(e instanceof ApiError) || (e.status !== 400 && e.status !== 403 && e.status !== 409)) return null;
  const m = e.message.toLowerCase();
  if (m.includes('password')) return 'password';
  if (m.includes('username') && e.status !== 403) return 'username';
  return null;
}

// ---------------------------------------------------------------------------
// Bringing the guest config into an account (after sign-in)
// ---------------------------------------------------------------------------

export interface MergeOffer {
  /** The account it was made for: it disappears when another user (or a guest) takes over. */
  userId: number;
  extras: ConfigExtras;
}

let offer: MergeOffer | null = null;
const offerListeners = new Set<() => void>();

function setOffer(next: MergeOffer | null): void {
  if (next === offer) return;
  offer = next;
  for (const l of offerListeners) l();
}

/** After a sign-in: offer the subnets, wallets and notes of this browser's guest config that the account lacks. */
function offerGuestMerge(result: AuthResult): void {
  const guest = readGuestConfig();
  const extras = guest ? configExtras(result.config, guest) : null;
  setOffer(extras && hasExtras(extras) ? { userId: result.user.id, extras } : null);
}

export function dismissMergeOffer(): void {
  setOffer(null);
}

function subscribeOffer(listener: () => void): () => void {
  offerListeners.add(listener);
  return () => offerListeners.delete(listener);
}

const getOffer = (): MergeOffer | null => offer;

export function useMergeOffer(): MergeOffer | null {
  return useSyncExternalStore(subscribeOffer, getOffer, getOffer);
}

/** "Add 3 subnets and 2 wallets from this browser to your account?" */
export function mergeOfferText(extras: ConfigExtras): string {
  return `Add ${countsText(extras.subnets.length, extras.wallets.length, extras.notes.length)} from this browser to your account?`;
}

/** Adds the offered items to the account (union, account order first, within its limits). Resolves true once saved. */
export async function acceptMergeOffer(): Promise<boolean> {
  const current = offer;
  if (current === null) return true;
  const limits: ConfigLimits | null = getState().account?.limits ?? null;
  let added = { subnets: 0, wallets: 0, notes: 0 };
  let skipped = { subnets: 0, wallets: 0, notes: 0 };
  const ok = await updateConfig((c) => {
    const r = mergeExtras(c, current.extras, limits);
    added = r.added;
    skipped = r.skipped;
    return r.config;
  });
  if (!ok) return false;
  setOffer(null);
  const what = countsText(added.subnets, added.wallets, added.notes);
  const left = countsText(skipped.subnets, skipped.wallets, skipped.notes);
  const leftText = left ? `${left} did not fit within the account limits.` : undefined;
  if (what) toast({ tone: 'success', title: `Added ${what} to your account`, body: leftText });
  else if (leftText) toast({ tone: 'warning', title: 'Nothing was added', body: leftText });
  else toast({ tone: 'info', title: 'Your account already has them' });
  return true;
}
