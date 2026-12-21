import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api';
import { channelErrorText, chatIdProblem, linkDeadline, TELEGRAM_LINK_MAX_WAIT_MS, webhookProblem } from './channelModel';

describe('chatIdProblem', () => {
  it('accepts chat ids, group ids and public channels', () => {
    expect(chatIdProblem('123456789')).toBeNull();
    expect(chatIdProblem(' -1001234567890 ')).toBeNull();
    expect(chatIdProblem('@my_channel')).toBeNull();
  });

  it('explains anything else', () => {
    expect(chatIdProblem('')).toBe('Enter the chat ID.');
    expect(chatIdProblem('12 34')).toMatch(/numeric chat ID/);
    expect(chatIdProblem('@abc')).toMatch(/numeric chat ID/);
    expect(chatIdProblem('1'.repeat(21))).toMatch(/numeric chat ID/);
  });
});

describe('webhookProblem', () => {
  const token = 'abcdefghijklmnopqrstuvwxyz_-0123456789';

  it('accepts Discord webhook URLs on every Discord host', () => {
    expect(webhookProblem(`https://discord.com/api/webhooks/123456789012/${token}`)).toBeNull();
    expect(webhookProblem(` https://canary.discordapp.com/api/webhooks/123456789012/${token}/ `)).toBeNull();
    expect(webhookProblem(`https://ptb.discord.com/api/webhooks/123456789012/${token}`)).toBeNull();
  });

  it('refuses other URLs', () => {
    expect(webhookProblem('')).toBe('Paste the webhook URL.');
    expect(webhookProblem('discord.com/api/webhooks/1/2')).toMatch(/webhook URL from Discord/);
    expect(webhookProblem(`http://discord.com/api/webhooks/123456789012/${token}`)).toMatch(/webhook URL/);
    expect(webhookProblem(`https://discord.com.evil.example/api/webhooks/123456789012/${token}`)).toMatch(/webhook URL/);
    expect(webhookProblem(`https://discord.com/api/webhooks/123456789012/${token}?wait=true`)).toMatch(/webhook URL/);
    expect(webhookProblem('https://discord.com/api/webhooks/123456789012/short')).toMatch(/webhook URL/);
  });
});

describe('linkDeadline', () => {
  it('stops at the link expiry in local time, or after the maximum wait', () => {
    const now = 1_000_000;
    // The server clock runs 5 s ahead: its expiry is 5 s earlier locally.
    expect(linkDeadline(now + 60_000, 5000, now)).toBe(now + 55_000);
    expect(linkDeadline(now + 3_600_000, 0, now)).toBe(now + TELEGRAM_LINK_MAX_WAIT_MS);
  });
});

describe('channelErrorText', () => {
  it('rewords validation messages that name a request field', () => {
    expect(channelErrorText(new ApiError(400, 'telegramChatId must be a chat id such as 123456789'))).toMatch(/^Enter a numeric chat ID/);
    expect(channelErrorText(new ApiError(400, 'discordWebhookUrl must be a Discord webhook URL'))).toMatch(/^Paste the webhook URL/);
  });

  it('turns other messages into sentences', () => {
    expect(channelErrorText(new ApiError(503, 'cannot reach Telegram right now; try again in a minute'))).toBe(
      'Cannot reach Telegram right now; try again in a minute.',
    );
    expect(channelErrorText(new Error('Done!'))).toBe('Done!');
  });
});
