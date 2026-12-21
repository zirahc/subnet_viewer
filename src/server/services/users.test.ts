import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../db.js';
import { ValidationError } from './configStore.js';
import {
  AccountError,
  MAX_SESSIONS,
  SESSION_RENEW_MS,
  SESSION_TTL_MS,
  UserStore,
  hashPassword,
  hashToken,
  parseDiscordWebhookUrl,
  parseTelegramChatId,
  validatePassword,
  validateUsername,
  verifyPassword,
  webhookHint,
} from './users.js';

const PW = 'correct horse battery';
const T0 = 1_800_000_000_000;
const HOUR = 3_600_000;

function rejection(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ValidationError);
    return (e as Error).message;
  }
  throw new Error('expected a ValidationError');
}

describe('validation', () => {
  it('accepts usernames of 3-32 letters, digits, "_", "." and "-", trimmed', () => {
    expect(validateUsername('  Alice_01  ')).toBe('Alice_01');
    expect(validateUsername('a.b-c')).toBe('a.b-c');
    expect(validateUsername('x'.repeat(32))).toHaveLength(32);
    const shape = 'username must be 3 to 32 characters (letters, digits, "_", "." or "-"), starting with a letter or digit';
    for (const bad of ['ab', 'x'.repeat(33), '_alice', '.alice', 'al ice', 'alice!', 'ålice', '']) expect(rejection(() => validateUsername(bad))).toBe(shape);
    expect(rejection(() => validateUsername(undefined))).toBe('username is required');
    expect(rejection(() => validateUsername(42))).toBe('username is required');
  });

  it('reserves admin-like usernames, ignoring case', () => {
    for (const name of ['admin', 'Administrator', 'ROOT', 'system', 'guest', 'api', 'support', 'moderator', 'owner', 'null', 'undefined']) {
      expect(rejection(() => validateUsername(name))).toBe('that username is reserved; choose another');
    }
  });

  it('accepts passwords of 8-128 characters that are not the username', () => {
    expect(validatePassword('12345678', 'alice')).toBe('12345678');
    expect(validatePassword('x'.repeat(128), 'alice')).toHaveLength(128);
    // spaces are kept as typed
    expect(validatePassword(' spaced out ', 'alice')).toBe(' spaced out ');
    expect(rejection(() => validatePassword('1234567', 'alice'))).toBe('password must be 8 to 128 characters');
    expect(rejection(() => validatePassword('x'.repeat(129), 'alice'))).toBe('password must be 8 to 128 characters');
    expect(rejection(() => validatePassword('Alice1234', 'alice1234'))).toBe('password must not be the same as the username');
    expect(rejection(() => validatePassword(null, 'alice'))).toBe('password is required');
    expect(rejection(() => validatePassword('short', 'alice', 'new password'))).toBe('new password must be 8 to 128 characters');
  });

  it('accepts Telegram chat ids and public channel names', () => {
    expect(parseTelegramChatId('123456789')).toBe('123456789');
    expect(parseTelegramChatId(' -1001234567890 ')).toBe('-1001234567890');
    expect(parseTelegramChatId(42)).toBe('42');
    expect(parseTelegramChatId('@my_channel')).toBe('@my_channel');
    expect(parseTelegramChatId('')).toBeNull();
    expect(parseTelegramChatId(null)).toBeNull();
    for (const bad of ['abc', '12a', '@abc', '@1channel', '1'.repeat(21), '--5']) {
      expect(rejection(() => parseTelegramChatId(bad))).toMatch(/^telegramChatId must be a chat id/);
    }
    expect(rejection(() => parseTelegramChatId({}))).toBe('telegramChatId must be a string or null');
  });

  it('accepts Discord webhook URLs only, normalized, without echoing them in errors', () => {
    const token = 'abcdefghijklmnopqrstuvwxyz_SECRET-12';
    const normal = `https://discord.com/api/webhooks/123456789012345678/${token}`;
    for (const host of ['discord.com', 'discordapp.com', 'ptb.discord.com', 'canary.discord.com', 'canary.discordapp.com']) {
      expect(parseDiscordWebhookUrl(`https://${host}/api/webhooks/123456789012345678/${token}`)).toBe(normal);
    }
    expect(parseDiscordWebhookUrl(` ${normal}/ `)).toBe(normal);
    expect(parseDiscordWebhookUrl('')).toBeNull();
    expect(parseDiscordWebhookUrl(null)).toBeNull();
    const bad = [
      `http://discord.com/api/webhooks/123456789012345678/${token}`,
      `https://evil.example/api/webhooks/123456789012345678/${token}`,
      `https://discord.com.evil.example/api/webhooks/123456789012345678/${token}`,
      `https://discord.com:8443/api/webhooks/123456789012345678/${token}`,
      `https://user:pw@discord.com/api/webhooks/123456789012345678/${token}`,
      `https://discord.com/api/webhooks/123456789012345678/${token}?wait=true`,
      `https://discord.com/api/webhooks/123456789012345678/${token}#x`,
      `https://discord.com/api/webhooks/abc/${token}`,
      'https://discord.com/api/webhooks/123456789012345678/short',
      `https://discord.com/api/v10/webhooks/123456789012345678/${token}`,
      'not a url',
    ];
    for (const url of bad) {
      const message = rejection(() => parseDiscordWebhookUrl(url));
      expect(message).toBe('discordWebhookUrl must be a Discord webhook URL: https://discord.com/api/webhooks/<id>/<token>');
      expect(message).not.toContain(token);
    }
    expect(rejection(() => parseDiscordWebhookUrl(5))).toBe('discordWebhookUrl must be a string or null');
  });

  it('masks a webhook for display', () => {
    expect(webhookHint('https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz')).toBe('discord.com/api/webhooks/1234…/••••wxyz');
  });
});

describe('password hashes', () => {
  it('stores scrypt$N$r$p$salt$hash with a fresh salt and verifies in constant time', async () => {
    const stored = await hashPassword(PW);
    const parts = stored.split('$');
    expect(parts.slice(0, 4)).toEqual(['scrypt', '16384', '8', '1']);
    expect(Buffer.from(parts[4], 'base64')).toHaveLength(16);
    expect(Buffer.from(parts[5], 'base64')).toHaveLength(32);
    expect(await hashPassword(PW)).not.toBe(stored);
    expect(await verifyPassword(PW, stored)).toBe(true);
    expect(await verifyPassword(`${PW} `, stored)).toBe(false);
  });

  it('treats composed and decomposed accents alike', async () => {
    const stored = await hashPassword('caf\u00e9 au lait');
    expect(await verifyPassword('cafe\u0301 au lait', stored)).toBe(true);
  });

  it('rejects malformed or unsafe stored hashes', async () => {
    const [, , , , salt, key] = (await hashPassword(PW)).split('$');
    for (const bad of ['', 'plain', `bcrypt$16384$8$1$${salt}$${key}`, `scrypt$1000$8$1$${salt}$${key}`, `scrypt$4194304$8$1$${salt}$${key}`, `scrypt$16384$8$1$${salt}$`, `scrypt$16384$8$1$!!$${key}`]) {
      expect(await verifyPassword(PW, bad)).toBe(false);
    }
  });

  it('hashes session tokens with SHA-256', () => {
    expect(hashToken('abc')).toBe(createHash('sha256').update('abc').digest('hex'));
  });
});

describe('UserStore', () => {
  let db: Db;
  let clock: number;
  const store = (cfg: { signupOpen?: boolean; maxUsers?: number } = {}): UserStore =>
    new UserStore(db, { signupOpen: cfg.signupOpen ?? true, maxUsers: cfg.maxUsers ?? 100 }, { now: () => clock });

  beforeEach(() => {
    db = new Db(':memory:');
    clock = T0;
  });

  afterEach(() => {
    db.close();
  });

  it('creates accounts with a unique name ignoring case', async () => {
    const users = store();
    const alice = await users.signUp('  Alice ', PW);
    expect(alice).toEqual({ id: alice.id, username: 'Alice', createdAt: T0 });
    expect(users.exists('ALICE')).toBe(true);
    expect(users.getUser(alice.id)).toEqual(alice);
    await expect(users.signUp('alice', 'another password')).rejects.toMatchObject({ code: 'taken', message: 'that username is taken' });
    await expect(users.signUp('ab', PW)).rejects.toBeInstanceOf(ValidationError);
    expect(users.count()).toBe(1);
    // only the hash is stored
    expect(db.getUserById(alice.id)?.passHash).toMatch(/^scrypt\$/);
  });

  it('creates the account and its first config together or not at all', async () => {
    const users = store();
    await expect(
      users.signUp('bob', PW, () => {
        throw new Error('config refused');
      }),
    ).rejects.toThrow('config refused');
    expect(users.exists('bob')).toBe(false);
    let created = 0;
    const bob = await users.signUp('bob', PW, (id) => {
      created = id;
      db.setUserConfig(id, { version: 1 }, T0);
    });
    expect(created).toBe(bob.id);
    expect(db.listUserConfigs().map((c) => c.userId)).toEqual([bob.id]);
  });

  it('closes sign-up by setting or at the account limit', async () => {
    const closed = store({ signupOpen: false });
    expect(closed.signupOpen()).toBe(false);
    await expect(closed.signUp('carol', PW)).rejects.toMatchObject({ code: 'closed', message: 'sign-up is closed on this server' });

    const small = store({ maxUsers: 1 });
    expect(small.signupOpen()).toBe(true);
    await small.signUp('carol', PW);
    expect(small.signupOpen()).toBe(false);
    const error = await small.signUp('dave', PW).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AccountError);
    expect(error).toMatchObject({ code: 'full', message: 'this server has reached its account limit; sign-up is closed' });
  });

  it('authenticates by username (any case) and password', async () => {
    const users = store();
    const alice = await users.signUp('Alice', PW);
    clock += HOUR;
    expect(await users.authenticate(' alice ', PW)).toEqual(alice);
    expect(db.getUserById(alice.id)?.lastLoginAt).toBe(T0 + HOUR);
    expect(await users.authenticate('alice', 'wrong password')).toBeNull();
    expect(await users.authenticate('nobody', PW)).toBeNull();
    expect(await users.authenticate('x'.repeat(200), PW)).toBeNull();
    expect(await users.checkPassword(alice.id, PW)).toBe(true);
    expect(await users.checkPassword(alice.id, 'wrong password')).toBe(false);
    expect(await users.checkPassword(999, PW)).toBe(false);
  });

  it('changes passwords', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    await expect(users.setPassword(alice.id, 'short')).rejects.toThrow('new password must be 8 to 128 characters');
    await users.setPassword(alice.id, 'a brand new secret');
    expect(await users.authenticate('alice', PW)).toBeNull();
    expect(await users.authenticate('alice', 'a brand new secret')).toEqual(alice);
  });

  it('keeps only the hash of session tokens', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    const s = users.createSession(alice.id);
    expect(s.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.tokenHash).toBe(hashToken(s.token));
    expect(s.expiresAt).toBe(T0 + SESSION_TTL_MS);
    expect(db.getSession(s.tokenHash)).toMatchObject({ userId: alice.id, createdAt: T0, expiresAt: T0 + SESSION_TTL_MS });
    expect(db.getSession(s.token)).toBeNull();
    expect(users.resolveSession(s.token)).toEqual({ user: alice, tokenHash: s.tokenHash, renewedUntil: null });
    expect(users.resolveSession(s.tokenHash)).toBeNull();
    expect(users.resolveSession('not a token')).toBeNull();
    expect(users.resolveSession('A'.repeat(43))).toBeNull();
  });

  it('slides the expiry at most once a day and ends expired sessions', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    const { token, tokenHash } = users.createSession(alice.id);
    clock = T0 + SESSION_RENEW_MS - 1;
    expect(users.resolveSession(token)?.renewedUntil).toBeNull();
    clock = T0 + SESSION_RENEW_MS;
    expect(users.resolveSession(token)?.renewedUntil).toBe(clock + SESSION_TTL_MS);
    expect(db.getSession(tokenHash)).toMatchObject({ expiresAt: clock + SESSION_TTL_MS, lastSeenAt: clock });
    // renewed: still valid past the first expiry
    clock = T0 + SESSION_TTL_MS + HOUR;
    expect(users.resolveSession(token)?.user).toEqual(alice);
    // and expired a full TTL after the last renewal
    clock = db.getSession(tokenHash)!.expiresAt;
    expect(users.resolveSession(token)).toBeNull();
    expect(db.getSession(tokenHash)).toBeNull();
  });

  it(`keeps the newest ${MAX_SESSIONS} sessions of a user`, async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    const first = users.createSession(alice.id);
    for (let i = 1; i < MAX_SESSIONS; i++) {
      clock++;
      expect(users.createSession(alice.id).dropped).toEqual([]);
    }
    clock++;
    const last = users.createSession(alice.id);
    expect(last.dropped).toEqual([first.tokenHash]);
    expect(users.resolveSession(first.token)).toBeNull();
    expect(users.resolveSession(last.token)?.user).toEqual(alice);
  });

  it('ends one, all other, and expired sessions', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    const bob = await users.signUp('bob', PW);
    const a1 = users.createSession(alice.id);
    const a2 = users.createSession(alice.id);
    const a3 = users.createSession(alice.id);
    const b1 = users.createSession(bob.id);
    users.endSession(a1.tokenHash);
    expect(users.resolveSession(a1.token)).toBeNull();
    expect(users.endOtherSessions(alice.id, a3.tokenHash)).toEqual([a2.tokenHash]);
    expect(users.resolveSession(a3.token)?.user).toEqual(alice);
    expect(users.resolveSession(b1.token)?.user).toEqual(bob);
    clock = T0 + SESSION_TTL_MS;
    expect(users.pruneSessions().sort()).toEqual([a3.tokenHash, b1.tokenHash].sort());
  });

  it('deletes an account with its sessions', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    const s = users.createSession(alice.id);
    expect(users.delete(alice.id)).toEqual([s.tokenHash]);
    expect(users.getUser(alice.id)).toBeNull();
    expect(users.resolveSession(s.token)).toBeNull();
    expect(await users.authenticate('alice', PW)).toBeNull();
  });

  it('stores push channels and lists the destinations', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    expect(users.channels(alice.id)).toEqual({ telegramChatId: null, discordWebhook: null });
    expect(users.destinations(alice.id)).toEqual([]);
    const webhook = 'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz';
    users.setTelegramChatId(alice.id, '-100123');
    users.setDiscordWebhook(alice.id, webhook);
    expect(users.destinations(alice.id)).toEqual([
      { channel: 'telegram', chatId: '-100123' },
      { channel: 'discord', webhookUrl: webhook },
    ]);
    users.setTelegramChatId(alice.id, null);
    expect(users.destinations(alice.id)).toEqual([{ channel: 'discord', webhookUrl: webhook }]);
    expect(users.channels(999)).toBeNull();
    expect(users.destinations(999)).toEqual([]);
  });

  it('refuses password work beyond 2 running and 32 waiting hashes', async () => {
    const users = store();
    const alice = await users.signUp('alice', PW);
    const results = await Promise.allSettled(Array.from({ length: 40 }, () => users.checkPassword(alice.id, PW)));
    const busy = results.filter((r) => r.status === 'rejected');
    expect(busy).toHaveLength(6);
    expect((busy[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'busy', message: 'the server is busy; try again in a moment' });
    expect(results.filter((r) => r.status === 'fulfilled' && r.value === true)).toHaveLength(34);
  });
});
