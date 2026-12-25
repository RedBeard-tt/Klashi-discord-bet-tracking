import { describe, expect, it, vi } from 'vitest';
import { embedSize, importSummaryEmbed, leaderboardEmbed, newBetEmbed, opsAlertEmbed, parseComboLegs, settlementEmbed, updateEmbed, userBetsEmbed } from '../src/discord/embeds.js';
import type { ImportedBet } from '../src/importPositions.js';
import { DiscordPoster } from '../src/discord/poster.js';
import type { BetRow, LeaderboardRow } from '../src/db/index.js';
import type { MarketInfo } from '../src/classify/index.js';

function bet(overrides: Partial<BetRow> = {}): BetRow {
  return {
    order_id: 'o1',
    user_name: 'TJ',
    market_ticker: 'KXNFLGAME-26SEP08-DET',
    side: 'yes',
    qty_cc: 1000,
    open_qty_cc: 1000,
    cost_micro: 7_500_000,
    fees_micro: 70_000,
    realized_pnl_micro: 0,
    status: 'open',
    first_fill_ts_ms: 1_700_000_000_000,
    last_fill_ts_ms: 1_700_000_000_000,
    posted_at: null,
    result_posted_at: null,
    settled_at: null,
    created_at: 1_700_000_000_000,
    ...overrides,
  };
}

const market: MarketInfo = {
  marketTicker: 'KXNFLGAME-26SEP08-DET',
  marketTitle: 'Will the Lions beat the Packers?',
  eventTitle: 'Lions vs Packers',
  sport: 'Football',
  isSport: true,
  source: 'tags',
};

const COMBO_TITLE =
  'yes Reg Time: Both Teams To Score,yes Ousmane Dembele: 1+,no Goal Diff Reg Time: France wins by more than 1.5 goals';

const comboMarket: MarketInfo = {
  marketTicker: 'KXMVESPORTSMULTIGAMEEXTENDED-S20267165',
  marketTitle: COMBO_TITLE,
  eventTitle: 'Combo',
  sport: 'Exotics',
  isSport: true,
  source: 'tags',
};

describe('parseComboLegs', () => {
  it('splits the real production combo title into legs with sides and text', () => {
    const legs = parseComboLegs(COMBO_TITLE);
    expect(legs).toEqual([
      { side: 'yes', text: 'Reg Time: Both Teams To Score' },
      { side: 'yes', text: 'Ousmane Dembele: 1+' },
      { side: 'no', text: 'Goal Diff Reg Time: France wins by more than 1.5 goals' },
    ]);
  });

  it('returns null for a normal title that merely contains a comma', () => {
    expect(parseComboLegs('Will X, Y happen?')).toBeNull();
    expect(parseComboLegs('Lions vs Packers')).toBeNull();
  });

  it('merges an embedded comma back into the leg it belongs to', () => {
    const legs = parseComboLegs('yes France wins, but only by 1,no Draw');
    expect(legs).toEqual([
      { side: 'yes', text: 'France wins, but only by 1' },
      { side: 'no', text: 'Draw' },
    ]);
  });

  it('requires at least two legs', () => {
    expect(parseComboLegs('yes Only one leg')).toBeNull();
    expect(parseComboLegs('yes One leg, with a comma')).toBeNull();
  });

  it('is case-insensitive on the yes/no prefix and preserves leg casing', () => {
    const legs = parseComboLegs('YES Alpha Team,No Beta Team');
    expect(legs).toEqual([
      { side: 'yes', text: 'Alpha Team' },
      { side: 'no', text: 'Beta Team' },
    ]);
  });
});

describe('newBetEmbed', () => {
  it('titles the embed with the user and shows side, quantity, price, and stake', () => {
    const msg = newBetEmbed(bet(), market);
    const e = msg.embeds![0]!;
    expect(e.title).toBe('TJ placed a bet');
    expect(e.description).toContain('Will the Lions beat the Packers?');
    expect(e.description).toContain('YES');
    expect(e.description).toContain('10');
    expect(e.description).toContain('75');
    expect(e.fields!.find((f) => f.name === 'Stake')!.value).toBe('$7.57');
    expect(e.fields!.find((f) => f.name === 'To win')!.value).toBe('+$2.50');
    expect(embedSize(e)).toBeLessThanOrEqual(6000);
  });

  it('renders each combo leg on its own line with its own side', () => {
    const e = newBetEmbed(bet({ market_ticker: comboMarket.marketTicker }), comboMarket).embeds![0]!;
    const lines = e.description!.split('\n');
    expect(lines[0]).toContain('Reg Time: Both Teams To Score');
    expect(lines[1]).toContain('Ousmane Dembele: 1+');
    expect(lines[2]).toContain('France wins by more than 1.5 goals');
    expect(lines[2]).toContain('NO');
    // the whole combo title is never dumped onto one line
    expect(e.description).not.toContain(COMBO_TITLE);
  });

  it('renders structured mve_selected_legs when the packed title is missing', () => {
    const mve: MarketInfo = {
      marketTicker: 'KXMVECROSSCATEGORY-SHARD1-S2026BFDD91B00CC-78A431F5CD7',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      comboLegs: [
        { side: 'yes', text: 'Lakers ML', marketTicker: 'KXLEG-A' },
        { side: 'no', text: 'Over 220.5', marketTicker: 'KXLEG-B' },
        { side: 'yes', text: 'Chiefs win', marketTicker: 'KXLEG-C' },
        { side: 'yes', text: 'Both teams to score', marketTicker: 'KXLEG-D' },
      ],
    };
    const e = newBetEmbed(bet({ market_ticker: mve.marketTicker }), mve).embeds![0]!;
    const lines = e.description!.split('\n');
    expect(lines[0]).toContain('Lakers ML');
    expect(lines[0]).toContain('YES');
    expect(lines[1]).toContain('Over 220.5');
    expect(lines[1]).toContain('NO');
    expect(lines[2]).toContain('Chiefs win');
    expect(lines[3]).toContain('Both teams to score');
    expect(e.description).not.toContain(mve.marketTicker);
    // combo size line names the position as a whole
    expect(e.description).toMatch(/\*\*YES\*\*/);
  });

  it('prefers structured combo legs over a leftover packed title', () => {
    const e = newBetEmbed(bet({ market_ticker: comboMarket.marketTicker }), {
      ...comboMarket,
      comboLegs: [
        { side: 'yes', text: 'Structured A' },
        { side: 'no', text: 'Structured B' },
      ],
    }).embeds![0]!;
    expect(e.description).toContain('Structured A');
    expect(e.description).toContain('Structured B');
    expect(e.description).not.toContain('Ousmane Dembele');
  });

  it('never renders a Sport field', () => {
    const e = newBetEmbed(bet(), market).embeds![0]!;
    expect(e.fields!.some((f) => f.name === 'Sport')).toBe(false);
    expect(JSON.stringify(e)).not.toContain('Football');
  });

  it('marks backfilled bets', () => {
    const msg = newBetEmbed(bet(), market, { backfilled: true });
    expect(msg.embeds![0]!.description).toContain('backfilled');
  });

  it('clips very long titles to the 256-char limit', () => {
    const e = newBetEmbed(bet({ user_name: 'X'.repeat(500) }), market).embeds![0]!;
    expect(e.title!.length).toBeLessThanOrEqual(256);
  });

  it('shows the game and the line when the market title is only the strike', () => {
    const totals: MarketInfo = {
      marketTicker: 'KXMLBTOTAL-26SEP301400PHIATL-8',
      marketTitle: 'Over 7.5 runs scored',
      yesSubTitle: 'Over 7.5 runs scored',
      noSubTitle: 'Over 7.5 runs scored',
      eventTitle: 'Philadelphia vs Atlanta: Total Runs',
      sport: 'Baseball',
      isSport: true,
      source: 'tags',
    };
    const e = newBetEmbed(bet({ market_ticker: totals.marketTicker, side: 'no' }), totals).embeds![0]!;
    expect(e.description).toContain('Philadelphia vs Atlanta: Total Runs');
    expect(e.description).toContain('Over 7.5 runs scored');
    expect(e.description!.match(/Over 7\.5 runs scored/g)).toHaveLength(1);
  });

  it('appends the Kalshi strike/line subtitle for totals markets', () => {
    const totals: MarketInfo = {
      marketTicker: 'KXMLBTOTAL-26JUL212005DETCHC-8',
      marketTitle: 'Detroit vs Chicago C Total Runs?',
      yesSubTitle: 'Over 7.5 runs scored',
      noSubTitle: 'Over 7.5 runs scored',
      eventTitle: 'Detroit at Chicago C',
      sport: 'Baseball',
      isSport: true,
      source: 'tags',
    };
    const e = newBetEmbed(
      bet({ market_ticker: totals.marketTicker, side: 'no' }),
      totals,
    ).embeds![0]!;
    expect(e.description).toContain('Detroit vs Chicago C Total Runs?');
    expect(e.description).toContain('Over 7.5 runs scored');
    expect(e.description).toContain('NO');
  });

  it('does not duplicate the subtitle when it is already in the title', () => {
    const e = newBetEmbed(bet(), {
      ...market,
      marketTitle: 'Will Over 7.5 runs scored win?',
      yesSubTitle: 'Over 7.5 runs scored',
    }).embeds![0]!;
    expect(e.description!.match(/Over 7\.5 runs scored/g)).toHaveLength(1);
  });

  it('shows the contract on a NO bet and ignores a TBD no-label', () => {
    const e = newBetEmbed(bet({ side: 'no' }), {
      ...market,
      eventTitle: 'BTC 15 min · $73,675.90 target',
      eventSubTitle: 'Nov 10 - 10:30PM EST to 10:45PM EST',
      marketTitle: 'BTC price up in next 15 mins?',
      yesSubTitle: 'Target Price: $73,675.90',
      noSubTitle: 'Target price: TBD',
    }).embeds![0]!;
    expect(e.description).toContain('NO');
    expect(e.description).toContain('$73,675.90');
    expect(e.description).toContain('10:45PM');
    expect(e.description).not.toContain('TBD');
  });

  it('posts the half and the number once, without the slate date', () => {
    const e = newBetEmbed(bet(), {
      ...market,
      eventTitle: 'Pittsburgh vs Cincinnati: 1st Half Spread',
      eventSubTitle: 'PIT vs CIN (Nov 15)',
      marketTitle: 'Pittsburgh wins 1H by over 7.5 points?',
      yesSubTitle: 'Pittsburgh wins by over 7.5 points',
      noSubTitle: 'Pittsburgh wins by over 7.5 points',
      scope: '1st Half Spread',
      lineNote: '',
    }).embeds![0]!;
    expect(e.description).toContain('1st Half Spread');
    expect(e.description).toContain('wins 1H by over 7.5');
    expect(e.description).not.toContain('Nov 15');
    expect(e.description).not.toContain('wins by over 7.5 points');
  });

  it('adds an overtime note the title does not carry', () => {
    const e = newBetEmbed(bet(), {
      ...market,
      eventTitle: 'Pittsburgh vs Cincinnati: 2nd Half Winner',
      marketTitle: 'Will Pittsburgh win the 2nd Half?',
      yesSubTitle: 'Pittsburgh',
      scope: '2nd Half Winner',
      lineNote: 'including overtime',
    }).embeds![0]!;
    expect(e.description).toContain('including overtime');
    expect(e.description).toContain('2nd Half');
  });

  it('replaces a leg saved as a ticker with the packed parlay title', () => {
    const e = newBetEmbed(bet({ market_ticker: 'KXMVE-1' }), {
      marketTicker: 'KXMVE-1',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      yesSubTitle: 'yes Phoenix wins the 1st half,no Over 97.5 points',
      comboLegs: [
        { side: 'yes', text: 'KXLEG-MISS', marketTicker: 'KXLEG-MISS' },
        { side: 'no', text: 'Over 97.5 points', marketTicker: 'KXLEG-B' },
      ],
    }).embeds![0]!;
    expect(e.description).toContain('Phoenix wins the 1st half');
    expect(e.description).not.toContain('KXLEG-MISS');
    expect(e.description).toContain('Over 97.5 points');
  });

  it('clips a long parlay on a leg boundary', () => {
    const comboLegs = Array.from({ length: 40 }, (_, i) => ({
      side: 'yes' as const,
      text: `Leg ${i} ${'x'.repeat(180)}`,
      marketTicker: `KXLEG-${i}`,
    }));
    const e = newBetEmbed(bet({ market_ticker: 'KXMVE-LONG' }), {
      marketTicker: 'KXMVE-LONG',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      comboLegs,
    }).embeds![0]!;
    expect(e.description).toContain('…and ');
    expect(e.description).toContain('more');
    expect(e.description!.length).toBeLessThanOrEqual(4096);
    expect(e.description).not.toContain('Leg 39');
  });
});

describe('settlementEmbed', () => {
  it('shows the user, WIN outcome, net pnl, and no Sport field', () => {
    const msg = settlementEmbed(bet({ status: 'settled_win', realized_pnl_micro: 2_500_000, open_qty_cc: 0 }), market);
    const e = msg.embeds![0]!;
    expect(e.title).toBe('TJ won +$2.43');
    expect(e.fields!.find((f) => f.name === 'Net P&L')!.value).toBe('+$2.43');
    expect(e.description).toContain('Will the Lions beat the Packers?');
    expect(e.fields!.some((f) => f.name === 'Sport')).toBe(false);
  });

  it('shows LOSS with the loss amount and early-close marker', () => {
    const e = settlementEmbed(bet({ status: 'closed_early_loss', realized_pnl_micro: -1_000_000 }), market).embeds![0]!;
    expect(e.title).toContain('TJ lost');
    expect(e.title).toContain('(closed early)');
    expect(e.fields!.find((f) => f.name === 'Net P&L')!.value).toBe('-$1.07');
  });

  it('shows a push', () => {
    const e = settlementEmbed(bet({ status: 'voided', fees_micro: 0, realized_pnl_micro: 0, open_qty_cc: 0 }), market).embeds![0]!;
    expect(e.title).toBe('TJ pushed');
  });

  it('renders combo legs in the settlement description', () => {
    const e = settlementEmbed(
      bet({ market_ticker: comboMarket.marketTicker, status: 'settled_win', realized_pnl_micro: 2_500_000 }),
      comboMarket,
    ).embeds![0]!;
    expect(e.description).toContain('Ousmane Dembele: 1+');
    expect(e.description!.split('\n').length).toBeGreaterThanOrEqual(3);
  });

  it('marks each parlay pick on a settled loss and shows a dash for a missing value', () => {
    const mve: MarketInfo = {
      marketTicker: 'KXMVE-LOSS',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      comboLegs: [
        { side: 'yes', text: 'Mahomes 2+ passing touchdowns', marketTicker: 'KXLEG-A' },
        { side: 'yes', text: 'Chiefs moneyline', marketTicker: 'KXLEG-B' },
        { side: 'no', text: 'Over 47.5', marketTicker: 'KXLEG-C' },
      ],
    };
    const e = settlementEmbed(
      bet({
        user_name: 'Travis',
        market_ticker: mve.marketTicker,
        status: 'settled_loss',
        open_qty_cc: 0,
        realized_pnl_micro: -12_400_000,
        fees_micro: 0,
      }),
      mve,
      ['hit', 'miss', null],
    ).embeds![0]!;
    const lines = e.description!.split('\n');
    expect(e.title).toBe('Travis lost -$12.40');
    expect(lines[0]).toBe('[\u2713] 🟢 **YES** · Mahomes 2+ passing touchdowns');
    expect(lines[1]).toBe('[x] 🟢 **YES** · Chiefs moneyline');
    expect(lines[2]).toBe('[-] 🔴 **NO** · Over 47.5');
    expect(e.description).not.toContain('Missed');
  });

  const lostParlay = (legs: { side: 'yes' | 'no'; text: string }[]): [BetRow, MarketInfo] => [
    bet({ market_ticker: 'KXMVE-LOSS', status: 'settled_loss', open_qty_cc: 0, realized_pnl_micro: -5_000_000 }),
    {
      marketTicker: 'KXMVE-LOSS',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      comboLegs: legs.map((leg, i) => ({ ...leg, marketTicker: `KXLEG-${i}` })),
    },
  ];

  it('uses the uploaded images when given', () => {
    const [row, mve] = lostParlay([
      { side: 'yes', text: 'Leg A' },
      { side: 'yes', text: 'Leg B' },
      { side: 'no', text: 'Leg C' },
    ]);
    const icons = { hit: '<:leg_hit:1>', miss: '<:leg_miss:2>', open: '<:leg_open:3>' };
    const e = settlementEmbed(row, mve, ['hit', 'miss', null], icons).embeds![0]!;
    expect(e.description!.split('\n')).toEqual([
      '<:leg_hit:1> 🟢 **YES** · Leg A',
      '<:leg_miss:2> 🟢 **YES** · Leg B',
      '<:leg_open:3> 🔴 **NO** · Leg C',
    ]);
  });

  it('leaves a loss with no readable leg results plain', () => {
    const [row, mve] = lostParlay([
      { side: 'yes', text: 'Leg A' },
      { side: 'no', text: 'Leg B' },
    ]);
    const e = settlementEmbed(row, mve, undefined).embeds![0]!;
    expect(e.description).toBe('🟢 **YES** · Leg A\n🔴 **NO** · Leg B');
  });

  it('never cuts an image tag in half on a long parlay', () => {
    const [row, mve] = lostParlay(Array.from({ length: 60 }, () => ({ side: 'yes' as const, text: 'x'.repeat(100) })));
    const id = '1234567890123456789';
    const icons = { hit: `<:leg_hit:${id}>`, miss: `<:leg_miss:${id}>`, open: `<:leg_open:${id}>` };
    const e = settlementEmbed(row, mve, ['miss', ...Array(59).fill('hit')], icons).embeds![0]!;
    const lines = e.description!.split('\n');
    expect(e.description!.length).toBeLessThanOrEqual(4096);
    expect(lines.length).toBeGreaterThan(10);
    expect(lines.at(-1)).toMatch(/^\u2026and \d+ more$/);
    for (const line of lines.slice(0, -1)) expect(line).toMatch(/^<:leg_(hit|miss):\d{19}> 🟢 \*\*YES\*\* · x{100}$/);
  });

  it('does not mark parlay picks on a win or an early close', () => {
    const mve: MarketInfo = {
      marketTicker: 'KXMVE-WIN',
      sport: 'Other Sports',
      isSport: true,
      source: 'fallback',
      comboLegs: [
        { side: 'yes', text: 'Leg A', marketTicker: 'KXLEG-A' },
        { side: 'yes', text: 'Leg B', marketTicker: 'KXLEG-B' },
      ],
    };
    const win = settlementEmbed(
      bet({ market_ticker: mve.marketTicker, status: 'settled_win', realized_pnl_micro: 2_500_000, open_qty_cc: 0 }),
      mve,
      ['hit', 'hit'],
    ).embeds![0]!;
    expect(win.description!.split('\n')[0]).toBe('🟢 **YES** · Leg A');

    const early = settlementEmbed(
      bet({ market_ticker: mve.marketTicker, status: 'closed_early_loss', realized_pnl_micro: -1_000_000 }),
      mve,
      ['hit', 'miss'],
    ).embeds![0]!;
    expect(early.description!.split('\n')[0]).toBe('🟢 **YES** · Leg A');
  });
});

describe('updateEmbed', () => {
  it('is a gold ship post, with the title and body separate, and omits an empty body', () => {
    const body = [
      'This bot used to restart in silence. Those days are over, and honestly it was getting suspicious.',
      '',
      '**When a feature ships**',
      'You get one gold post, like this one.',
    ].join('\n');
    const e = updateEmbed('the channel just got louder', body).embeds![0]!;
    expect(e.title).toBe('🎉 the channel just got louder');
    expect(e.description).toBe(body);
    expect(e.description).toContain('**When a feature ships**');
    expect(e.footer?.text).toBe('Just shipped');
    expect(e.color).toBe(leaderboardEmbed([]).embeds![0]!.color);
    expect(e.color).not.toBe(opsAlertEmbed('status').embeds![0]!.color);

    const titleOnly = updateEmbed('show each parlay leg', '  ').embeds![0]!;
    expect(titleOnly.title).toBe('🎉 show each parlay leg');
    expect(titleOnly.description).toBeUndefined();
  });
});

describe('leaderboardEmbed', () => {
  it('ranks users, shows records, and keeps an overall line', () => {
    const rows: LeaderboardRow[] = [
      { user_name: 'Alice', wins: 3, losses: 1, pushes: 2, net_micro: 5_000_000, bets: 6 },
      { user_name: 'Bob', wins: 5, losses: 0, pushes: 0, net_micro: 500_000, bets: 5 },
    ];
    const e = leaderboardEmbed(rows).embeds![0]!;
    expect(e.title).toContain('Leaderboard');
    expect(e.fields).toHaveLength(2);
    expect(e.fields![0]!.name).toContain('Alice');
    expect(e.fields![0]!.value).toContain('3W');
    expect(e.fields![0]!.value).toContain('(2P)');
    expect(e.fields![0]!.value).toContain('+$5.00');
    expect(e.fields![1]!.name).toContain('Bob');
    expect(e.description).toContain('Overall');
  });

  it('caps at 25 fields with an overflow row and stays under limits for 30+ users', () => {
    const rows: LeaderboardRow[] = Array.from({ length: 40 }, (_, i) => ({
      user_name: `User ${i}`,
      wins: i,
      losses: 40 - i,
      pushes: i % 3,
      net_micro: (20 - i) * 1_000_000,
      bets: 40,
    }));
    const e = leaderboardEmbed(rows).embeds![0]!;
    expect(e.fields!.length).toBeLessThanOrEqual(25);
    expect(e.fields![e.fields!.length - 1]!.name).toContain('more');
    expect(embedSize(e)).toBeLessThanOrEqual(6000);
    expect(e.description).toContain('Overall');
  });

  it('handles the empty leaderboard', () => {
    const e = leaderboardEmbed([]).embeds![0]!;
    expect(e.description).toBe('No settled bets yet.');
    expect(e.fields).toHaveLength(0);
  });
});

describe('importSummaryEmbed', () => {
  it('renders one line per imported bet with side, title, quantity and cost', () => {
    const imported: ImportedBet[] = [
      { ticker: 'MKT-A', side: 'yes', qtyCc: 1_000, costMicro: 4_000_000 },
      { ticker: 'MKT-B', side: 'no', qtyCc: 500, costMicro: 3_000_000 },
    ];
    const info = new Map<string, MarketInfo>([
      ['MKT-A', { marketTicker: 'MKT-A', marketTitle: 'Will A happen?', sport: 'x', isSport: false, source: 'category' }],
    ]);
    const e = importSummaryEmbed('TJ', imported, info).embeds![0]!;
    expect(e.title).toBe("TJ's active bets are now tracked");
    const lines = e.description!.split('\n');
    expect(lines[0]).toContain('Will A happen?');
    expect(lines[0]).toContain('YES');
    expect(lines[0]).toContain('$4.00');
    expect(lines[1]).toContain('MKT-B'); // no metadata -> falls back to the ticker
    expect(lines[1]).toContain('NO');
    expect(lines[1]).toContain('$3.00');
    expect(embedSize(e)).toBeLessThanOrEqual(6000);
  });

  it('clips a long parlay on a leg boundary', () => {
    const leg = 'Pittsburgh vs Cincinnati: 1st Half Spread · Pittsburgh wins 1H by over 7.5 points? · Nov 15';
    const comboLegs = Array.from({ length: 49 }, (_, i) => ({
      side: 'yes' as const,
      text: `${leg} #${i}`,
      marketTicker: `KXLEG-${i}`,
    }));
    const info = new Map<string, MarketInfo>([
      ['KXMVE-LONG', { marketTicker: 'KXMVE-LONG', sport: 'Football', isSport: true, source: 'tags', comboLegs }],
    ]);
    const one = importSummaryEmbed(
      'TJ',
      [{ ticker: 'KXMVE-LONG', side: 'yes', qtyCc: 1_000, costMicro: 7_500_000 }],
      info,
    ).embeds![0]!;
    expect(one.description).toContain('#0');
    expect(one.description).toContain('…and ');
    expect(one.description).toContain('$7.50');
    expect(one.description).not.toContain('#48');
    expect(one.description!.length).toBeLessThanOrEqual(4096);

    const two = importSummaryEmbed(
      'TJ',
      [
        { ticker: 'KXMVE-LONG', side: 'yes', qtyCc: 1_000, costMicro: 7_500_000 },
        { ticker: 'KXMVE-LONG', side: 'no', qtyCc: 1_000, costMicro: 7_500_000 },
      ],
      info,
    ).embeds![0]!;
    expect(two.description).toContain('…and 1 more');
    expect(two.description).toContain('$7.50');
    expect(two.description!.endsWith('…')).toBe(false);
    expect(two.description!.length).toBeLessThanOrEqual(4096);
  });

  it('clips a huge import list to the 4096-char description limit', () => {
    const imported: ImportedBet[] = Array.from({ length: 500 }, (_, i) => ({
      ticker: `MKT-${i}`,
      side: 'yes' as const,
      qtyCc: 100,
      costMicro: 1_000_000,
    }));
    const e = importSummaryEmbed('TJ', imported, new Map()).embeds![0]!;
    expect(e.description!.length).toBeLessThanOrEqual(4096);
  });
});

describe('userBetsEmbed', () => {
  it('renders active + settled sections with a totals line', () => {
    const bets: BetRow[] = [
      bet({ order_id: 'open-1', status: 'open', qty_cc: 1_000, open_qty_cc: 1_000, cost_micro: 7_500_000, fees_micro: 70_000 }),
      bet({ order_id: 'won-1', status: 'settled_win', open_qty_cc: 0, realized_pnl_micro: 2_500_000, fees_micro: 70_000, market_ticker: 'MKT-B' }),
      bet({ order_id: 'lost-1', status: 'settled_loss', open_qty_cc: 0, realized_pnl_micro: -1_000_000, fees_micro: 0, market_ticker: 'MKT-C' }),
    ];
    const info = new Map<string, MarketInfo>([[market.marketTicker, market]]);
    const e = userBetsEmbed('TJ', bets, info).embeds![0]!;

    expect(e.title).toBe("TJ's tracked bets");
    expect(e.description).toContain('**1** active');
    expect(e.description).toContain('$7.50 at stake');
    expect(e.description).toContain('**2** settled');
    expect(e.description).toContain('net +$1.43'); // (2.50-0.07) + (-1.00)
    expect(e.description).toContain('**Active**');
    expect(e.description).toContain('**Settled**');
    expect(e.description).toContain('Will the Lions beat the Packers?'); // active title via metadata
    expect(e.description).toContain('win +$2.50'); // 10 contracts payout minus $7.50 cost
    expect(e.description).toContain('MKT-B'); // settled bet with no metadata falls back to ticker
    expect(e.description).toContain('+$2.43');
    expect(e.description).toContain('-$1.00');
    expect(embedSize(e)).toBeLessThanOrEqual(6000);
  });

  it('keeps the start of a long parlay inside /bets', () => {
    const leg = 'Pittsburgh vs Cincinnati: 1st Half Spread · Pittsburgh wins 1H by over 7.5 points? · Nov 15';
    const comboLegs = Array.from({ length: 49 }, (_, i) => ({
      side: 'yes' as const,
      text: `${leg} #${i}`,
      marketTicker: `KXLEG-${i}`,
    }));
    const e = userBetsEmbed(
      'TJ',
      [bet({ market_ticker: 'KXMVE-LONG', status: 'open', qty_cc: 1_000, open_qty_cc: 1_000, cost_micro: 7_500_000 })],
      new Map([
        ['KXMVE-LONG', { marketTicker: 'KXMVE-LONG', sport: 'Football', isSport: true, source: 'tags', comboLegs }],
      ]),
    ).embeds![0]!;
    expect(e.description).toContain('#0');
    expect(e.description).toContain('…and ');
    expect(e.description).toContain('win +');
    expect(e.description).not.toContain('#48');
    expect(e.description!.length).toBeLessThanOrEqual(4096);
  });

  it('uses the real settled count and net when the list is capped', () => {
    const bets: BetRow[] = [
      bet({ order_id: 'won-1', status: 'settled_win', open_qty_cc: 0, realized_pnl_micro: 1_000_000, fees_micro: 0 }),
    ];
    const e = userBetsEmbed('TJ', bets, new Map(), { count: 40, netMicro: 12_500_000 }).embeds![0]!;
    expect(e.description).toContain('**40** settled');
    expect(e.description).toContain('net +$12.50');
  });

  it('clips a huge bet list to the 4096-char limit and notes the remainder', () => {
    const bets: BetRow[] = Array.from({ length: 300 }, (_, i) =>
      bet({ order_id: `o${i}`, status: 'open', market_ticker: `MKT-${i}` }),
    );
    const e = userBetsEmbed('TJ', bets, new Map()).embeds![0]!;
    expect(e.description!.length).toBeLessThanOrEqual(4096);
    expect(e.description).toContain('more');
  });
});

describe('opsAlertEmbed', () => {
  it('builds', () => {
    expect(opsAlertEmbed('reconnected').embeds![0]!.description).toBe('reconnected');
  });
});

describe('DiscordPoster', () => {
  it('posts sequentially and returns the message id', async () => {
    const calls: string[] = [];
    const poster = new DiscordPoster({
      botToken: 'secret-token',
      channelId: '123456789012345678',
      minGapMs: 0,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push(String(init?.body));
        return new Response(JSON.stringify({ id: `msg-${calls.length}` }), { status: 200 });
      }) as typeof fetch,
    });
    const [a, b] = await Promise.all([poster.post({ content: 'one' }), poster.post({ content: 'two' })]);
    expect(a).toBe('msg-1');
    expect(b).toBe('msg-2');
    expect(calls[0]).toContain('one');
    expect(calls[1]).toContain('two');
  });

  it('honors 429 retry_after from the body and then succeeds', async () => {
    let n = 0;
    const poster = new DiscordPoster({
      botToken: 't',
      channelId: '123456789012345678',
      minGapMs: 0,
      fetchImpl: (async () => {
        n++;
        if (n === 1) return new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 });
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await poster.post({ content: 'x' })).toBe('ok');
    expect(n).toBe(2);
  });

  it('pauses the queue after repeated 429s instead of hammering', async () => {
    let n = 0;
    const poster = new DiscordPoster({
      botToken: 't',
      channelId: '123456789012345678',
      minGapMs: 0,
      rateLimitCooldownMs: 50,
      fetchImpl: (async () => {
        n++;
        if (n <= 3) return new Response(JSON.stringify({ retry_after: 0.01 }), { status: 429 });
        return new Response(JSON.stringify({ id: 'after-pause' }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await poster.post({ content: 'x' })).toBeNull();
    expect(n).toBe(3);
    expect(await poster.post({ content: 'y' })).toBe('after-pause');
    expect(n).toBe(4);
  }, 20_000);

  it('gives up on hard 4xx without retrying and keeps the queue alive', async () => {
    let n = 0;
    const poster = new DiscordPoster({
      botToken: 't',
      channelId: '123456789012345678',
      minGapMs: 0,
      fetchImpl: (async () => {
        n++;
        if (n === 1) return new Response('forbidden', { status: 403 });
        return new Response(JSON.stringify({ id: 'after-failure' }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await poster.post({ content: 'bad' })).toBeNull();
    expect(await poster.post({ content: 'good' })).toBe('after-failure');
    expect(n).toBe(2);
  });

  it('parks for a long retry_after and does not probe again until it elapses', async () => {
    let n = 0;
    const saved: number[] = [];
    const started = Date.now();
    const poster = new DiscordPoster({
      botToken: 't',
      channelId: '123456789012345678',
      minGapMs: 0,
      banThresholdMs: 500,
      setPausedUntil: (until) => {
        saved.push(until);
      },
      fetchImpl: (async () => {
        n++;
        if (n === 1) return new Response(JSON.stringify({ retry_after: 0.8, global: true }), { status: 429 });
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await poster.post({ content: 'x' })).toBe('ok');
    expect(n).toBe(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(saved[0]).toBeGreaterThan(started);
    expect(saved.at(-1)).toBe(0);
  });

  it('does not probe a multi-hour ban after 60 seconds, including a queued backlog', async () => {
    const started = Date.now();
    let clock = started;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const sleeps: number[] = [];
    const saved: number[] = [];
    let n = 0;
    try {
      const poster = new DiscordPoster({
        botToken: 't',
        channelId: '123456789012345678',
        minGapMs: 0,
        setPausedUntil: (until) => {
          saved.push(until);
        },
        sleepImpl: async (ms) => {
          sleeps.push(ms);
          // The backlog must still be waiting when the ban sleep starts.
          expect(n).toBe(1);
          clock += ms;
        },
        fetchImpl: (async () => {
          n++;
          if (n === 1) return new Response(JSON.stringify({ retry_after: 36_377 }), { status: 429 });
          return new Response(JSON.stringify({ id: `ok-${n}` }), { status: 200 });
        }) as typeof fetch,
      });
      const [first, second] = await Promise.all([
        poster.post({ content: 'backlog-a' }),
        poster.post({ content: 'backlog-b' }),
      ]);
      expect(first).toBe('ok-2');
      expect(second).toBe('ok-3');
      expect(n).toBe(3);
      expect(sleeps).toEqual([36_377_000 + 250]);
      expect(saved[0]).toBe(started + 36_377_000 + 250);
      expect(saved.at(-1)).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it('does not post while a previous ban is still in effect', async () => {
    let n = 0;
    const until = Date.now() + 400;
    const poster = new DiscordPoster({
      botToken: 't',
      channelId: '123456789012345678',
      minGapMs: 0,
      getPausedUntil: () => until,
      fetchImpl: (async () => {
        n++;
        return new Response(JSON.stringify({ id: 'ok' }), { status: 200 });
      }) as typeof fetch,
    });
    const started = Date.now();
    expect(await poster.post({ content: 'x' })).toBe('ok');
    expect(n).toBe(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
  });

  it('skips Discord HTTP entirely when postingEnabled is false', async () => {
    let n = 0;
    const poster = new DiscordPoster({
      botToken: 't',
      channelId: '123456789012345678',
      postingEnabled: false,
      fetchImpl: (async () => {
        n++;
        return new Response(JSON.stringify({ id: 'should-not' }), { status: 200 });
      }) as typeof fetch,
    });
    expect(await poster.post({ content: 'x' })).toBeNull();
    expect(n).toBe(0);
  });
});

describe('parseDiscord429', () => {
  it('takes the longest of body and headers, with a floor and padding', async () => {
    const { parseDiscord429 } = await import('../src/discord/poster.js');
    const res = new Response(JSON.stringify({ retry_after: 0.5, global: true }), {
      status: 429,
      headers: { 'retry-after': '1.5', 'x-ratelimit-reset-after': '2' },
    });
    const parsed = await parseDiscord429(res);
    expect(parsed.global).toBe(true);
    expect(parsed.waitMs).toBe(Math.ceil(2 * 1000) + 250);
  });

  it('honors a multi-hour retry_after instead of probing early', async () => {
    const { parseDiscord429 } = await import('../src/discord/poster.js');
    const res = new Response(JSON.stringify({ retry_after: 36_377 }), { status: 429 });
    const parsed = await parseDiscord429(res);
    expect(parsed.waitMs).toBe(36_377_000 + 250);
  });

  it('caps only corrupt retry_after values beyond a day', async () => {
    const { parseDiscord429 } = await import('../src/discord/poster.js');
    const res = new Response(JSON.stringify({ retry_after: 10_000_000 }), { status: 429 });
    const parsed = await parseDiscord429(res);
    expect(parsed.waitMs).toBe(24 * 60 * 60 * 1000);
  });
});
