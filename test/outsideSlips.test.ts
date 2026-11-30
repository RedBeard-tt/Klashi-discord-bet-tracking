import { describe, expect, it } from 'vitest';
import { BetTrackerDb } from '../src/db/index.js';
import { parseSlipDollars, readSlipImage, SlipReadError } from '../src/slips.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);

function slip(over: Partial<Parameters<BetTrackerDb['insertOutsideSlip']>[0]> = {}) {
  return {
    discordUserId: 'discord-1',
    displayName: 'tjpta',
    platform: 'PrizePicks',
    result: 'win' as const,
    stakeMicro: 10_000_000,
    payoutMicro: 30_000_000,
    note: null,
    slipHash: 'hash-1',
    imageMime: 'image/png',
    ...over,
  };
}

describe('parseSlipDollars', () => {
  it('accepts a dollar sign and thousands separators', () => {
    expect(parseSlipDollars('$25')).toBe(25_000_000);
    expect(parseSlipDollars('1,250.50')).toBe(1_250_500_000);
    expect(parseSlipDollars(' 10.10 ')).toBe(10_100_000);
  });

  it('rejects a negative or a word', () => {
    expect(() => parseSlipDollars('-10')).toThrow(SlipReadError);
    expect(() => parseSlipDollars('$nope')).toThrow(/25 or 25\.50/);
    expect(() => parseSlipDollars('')).toThrow(SlipReadError);
  });
});

describe('readSlipImage', () => {
  it('stops before downloading a file over 8MB', async () => {
    const fetchImpl = (async () => {
      throw new Error('should not download');
    }) as typeof fetch;
    await expect(
      readSlipImage({ url: 'https://cdn.example/big.png', size: 8 * 1024 * 1024 + 1, contentType: 'image/png' }, fetchImpl),
    ).rejects.toThrow(/8MB/);
  });

  it('rejects bytes that are not a png, jpeg, or webp', async () => {
    const fetchImpl = (async () => new Response(Buffer.from('not an image'), { status: 200 })) as typeof fetch;
    await expect(
      readSlipImage({ url: 'https://cdn.example/x', size: 12, contentType: 'application/octet-stream' }, fetchImpl),
    ).rejects.toThrow(/png, jpeg, or webp/);
  });

  it('sniffs a png when the type is missing', async () => {
    const fetchImpl = (async () => new Response(PNG, { status: 200 })) as typeof fetch;
    const image = await readSlipImage({ url: 'https://cdn.example/x', size: PNG.length, contentType: null }, fetchImpl);
    expect(image.mime).toBe('image/png');
    expect(image.bytes).toEqual(PNG);
  });
});

describe('outside slips', () => {
  it('keeps Kalshi totals free of outside rows and dedupes a screenshot', () => {
    const db = new BetTrackerDb(':memory:');
    db.upsertRegisteredUser({
      discord_user_id: 'discord-1',
      name: 'Travis',
      api_key_id: 'key',
      private_key_pem: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      registered_at: 1,
    });

    const first = db.insertOutsideSlip(slip());
    expect(first).not.toBe('duplicate');
    if (first === 'duplicate') throw new Error('expected an insert');
    expect(db.insertOutsideSlip(slip({ note: 'again' }))).toBe('duplicate');

    db.insertOutsideSlip(
      slip({
        discordUserId: 'discord-2',
        displayName: 'old name',
        slipHash: 'hash-2',
        result: 'loss',
        stakeMicro: 50_000_000,
        payoutMicro: 20_000_000,
      }),
    );
    db.insertOutsideSlip(
      slip({
        discordUserId: 'discord-2',
        displayName: 'new name',
        slipHash: 'hash-3',
        result: 'push',
        stakeMicro: 5_000_000,
        payoutMicro: 5_000_000,
      }),
    );
    db.insertOutsideSlip(
      slip({
        discordUserId: 'discord-3',
        displayName: 'bonus',
        slipHash: 'hash-4',
        result: 'loss',
        stakeMicro: 0,
        payoutMicro: 0,
      }),
    );

    expect(db.leaderboard()).toEqual([]);

    const board = db.outsideLeaderboard();
    expect(board.map((r) => r.user_name)).toEqual(['Travis', 'bonus', 'new name']);
    expect(board[0]).toMatchObject({ wins: 1, losses: 0, pushes: 0, net_micro: 20_000_000, bets: 1 });
    expect(board[1]).toMatchObject({ wins: 0, losses: 1, pushes: 0, net_micro: 0, bets: 1 });
    expect(board[2]).toMatchObject({ wins: 0, losses: 1, pushes: 1, net_micro: -30_000_000, bets: 2 });

    expect(() => db.insertOutsideSlip(slip({ slipHash: 'bad-win', result: 'win', stakeMicro: 50_000_000, payoutMicro: 20_000_000 }))).toThrow(
      /CHECK/,
    );

    const removed = db.deleteOwnOutsideSlip('discord-2');
    expect(removed?.slip_hash).toBe('hash-3');
    expect(db.deleteOwnOutsideSlip('discord-1', removed!.id)).toBeNull();
    expect(db.outsideLeaderboard().find((r) => r.user_name === 'old name')).toMatchObject({
      wins: 0,
      losses: 1,
      pushes: 0,
      net_micro: -30_000_000,
      bets: 1,
    });

    db.setOutsideSlipMessage(first.id, 'msg-9');
    const latest = db.deleteOwnOutsideSlip('discord-1', first.id);
    expect(latest?.message_id).toBe('msg-9');
    db.close();
  });
});
