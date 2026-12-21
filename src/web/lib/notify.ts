/**
 * User-facing notifications: the in-app toast queue, desktop notifications
 * (only while the tab is hidden; permission is requested on a user action
 * only) and a short WebAudio beep. Everything respects the prefs.
 */
import { useSyncExternalStore } from 'react';
import { navigate } from 'wouter/use-browser-location';
import type { AlertRecord, AlertSeverity } from '../../shared/types';
import { alertBodyLines, alertFinality, alertTitleText, joinToastLines } from './alertText';
import { routes } from './links';
import { getPrefs, severityRank } from './prefs';

export type ToastTone = 'info' | 'success' | 'warning' | 'critical' | 'error';

export interface Toast {
  id: number;
  tone: ToastTone;
  title: string;
  body?: string;
  /** In-app route opened when the toast is clicked. */
  href?: string;
  /** Auto-dismiss delay; 0 keeps the toast until dismissed. */
  ttlMs: number;
  createdAt: number;
  /** Set for toasts that come from a server alert. */
  alertId?: number;
}

export interface ToastInput {
  tone?: ToastTone;
  title: string;
  body?: string;
  href?: string;
  ttlMs?: number;
  alertId?: number;
}

const MAX_TOASTS = 5;
const TTL: Record<ToastTone, number> = { info: 6000, success: 4000, warning: 9000, critical: 15000, error: 8000 };

let toasts: readonly Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of listeners) l();
}

export function toast(input: ToastInput): number {
  const tone = input.tone ?? 'info';
  const t: Toast = {
    id: nextId++,
    tone,
    title: input.title,
    body: input.body,
    href: input.href,
    ttlMs: input.ttlMs ?? TTL[tone],
    createdAt: Date.now(),
    alertId: input.alertId,
  };
  toasts = [...toasts, t].slice(-MAX_TOASTS);
  emit();
  return t.id;
}

export function dismissToast(id: number): void {
  const next = toasts.filter((t) => t.id !== id);
  if (next.length === toasts.length) return;
  toasts = next;
  emit();
}

export function clearToasts(): void {
  if (toasts.length === 0) return;
  toasts = [];
  emit();
}

function subscribeToasts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const getToasts = (): readonly Toast[] => toasts;

export function useToasts(): readonly Toast[] {
  return useSyncExternalStore(subscribeToasts, getToasts, getToasts);
}

// ---------------------------------------------------------------------------
// Desktop notifications
// ---------------------------------------------------------------------------

export type DesktopPermission = NotificationPermission | 'unsupported';

export function desktopPermission(): DesktopPermission {
  return typeof window !== 'undefined' && 'Notification' in window ? Notification.permission : 'unsupported';
}

/** Ask for permission. Call this only from a click or key handler (browsers ignore other requests). */
export async function requestDesktopPermission(): Promise<DesktopPermission> {
  if (desktopPermission() === 'unsupported') return 'unsupported';
  try {
    return await Notification.requestPermission();
  } catch {
    return Notification.permission;
  }
}

function showDesktop(title: string, body: string, href: string, tag: string): void {
  if (desktopPermission() !== 'granted') return;
  try {
    const n = new Notification(title, { body, tag });
    n.onclick = () => {
      window.focus();
      navigate(href);
      n.close();
    };
  } catch {
    // Some platforms (Android Chrome) only allow notifications from a service worker.
  }
}

// ---------------------------------------------------------------------------
// Sound
// ---------------------------------------------------------------------------

type AudioContextCtor = typeof AudioContext;
let audio: AudioContext | null = null;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === 'undefined') return null;
  if (typeof AudioContext !== 'undefined') return AudioContext;
  return (window as Window & { webkitAudioContext?: AudioContextCtor }).webkitAudioContext ?? null;
}

/** Creates or resumes the audio context; must run inside a user gesture to be allowed to play. */
export function unlockAudio(): void {
  const Ctor = audioContextCtor();
  if (!Ctor) return;
  try {
    audio ??= new Ctor();
    if (audio.state === 'suspended') void audio.resume();
  } catch {
    audio = null;
  }
}

const TONES: Record<AlertSeverity, readonly number[]> = { info: [523], warning: [740], critical: [880, 660] };

/** A short, quiet sine beep (two tones for critical). Silent until audio was unlocked by a gesture. */
export function beep(severity: AlertSeverity = 'info'): void {
  const ctx = audio;
  if (!ctx || ctx.state !== 'running') return;
  let t = ctx.currentTime + 0.01;
  for (const freq of TONES[severity]) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.12, t + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.16);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t);
    osc.stop(t + 0.18);
    t += 0.2;
  }
}

let notifyInitialized = false;

/** Installs the one-time audio unlock on the first user gesture. */
export function initNotify(): void {
  if (notifyInitialized || typeof window === 'undefined') return;
  notifyInitialized = true;
  const unlock = (): void => {
    unlockAudio();
    window.removeEventListener('pointerdown', unlock, true);
    window.removeEventListener('keydown', unlock, true);
  };
  window.addEventListener('pointerdown', unlock, true);
  window.addEventListener('keydown', unlock, true);
}

// ---------------------------------------------------------------------------
// Alerts
// ---------------------------------------------------------------------------

export function alertHref(alert: Pick<AlertRecord, 'netuid' | 'address'>): string {
  if (alert.netuid !== null) return routes.subnet(alert.netuid);
  if (alert.address) return routes.wallet(alert.address);
  return routes.alerts;
}

/**
 * Routes a new server alert to a toast, a beep and a desktop notification, per
 * prefs. They show the body as plain text without its explorer URL (the toast
 * opens the subnet or wallet page; the history keeps the link). Finality is
 * worked out now from the finalized head (`finalizedBlock`), not taken from
 * the stored body.
 */
export function notifyAlert(alert: AlertRecord, finalizedBlock: number | null = null): void {
  const prefs = getPrefs();
  const rank = severityRank(alert.severity);
  const href = alertHref(alert);
  const title = alertTitleText(alert.title);
  const unconfirmed = alertFinality(alert, alert.block, finalizedBlock) === 'unconfirmed';
  const lines = alertBodyLines(alert.body);
  if (unconfirmed) lines.push('Unconfirmed: block not finalized yet');
  if (rank >= severityRank(prefs.toastMinSeverity)) {
    const body = joinToastLines(lines);
    toast({ tone: alert.severity, title, body: body || undefined, href, alertId: alert.id });
  }
  if (prefs.sound && rank >= severityRank(prefs.soundMinSeverity)) beep(alert.severity);
  if (prefs.desktop && document.visibilityState === 'hidden') {
    showDesktop(title, lines.join('\n'), href, `sv-alert-${alert.id}`);
  }
}
