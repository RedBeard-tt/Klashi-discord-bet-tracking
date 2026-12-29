import { describe, expect, it } from 'vitest';
import { embedSize, importSummaryEmbed, leaderboardEmbed, newBetEmbed, opsAlertEmbed, parseComboLegs, settlementEmbed, updateEmbed, userBetsEmbed } from '../src/discord/embeds.js';
import type { ImportedBet } from '../src/importPositions.js';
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

const DOTS = { placed: '<:pick_placed:1>', hit: '<:pick_hit:2>', miss: '<:pick_miss:3>', open: '<:pick_open:4>' };
/** The first word of each pick line. */
const dotsOf = (e: { description?: string }) => e.description!.split('\n\n')[0]!.split('\n').map((line) => line.split(' ')[0]);

describe('newBetEmbed', () => {
  it('puts an empty dot on every pick, whichever side it is', () => {
    expect(dotsOf(newBetEmbed(bet({ side: 'yes' }), market, { dots: DOTS }).embeds![0]!)).toEqual([DOTS.placed]);
    expect(dotsOf(newBetEmbed(bet({ side: 'no' }), market, { dots: DOTS }).embeds![0]!)).toEqual([DOTS.placed]);
    const combo = newBetEmbed(bet({ market_ticker: comboMarket.marketTicker }), comboMarket, { dots: DOTS }).embeds![0]!;
    expect(dotsOf(combo)).toEqual([DOTS.placed, DOTS.placed, DOTS.placed]);
  });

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

  const parlay = (legs: { side: 'yes' | 'no'; text: string }[]): MarketInfo => ({
    marketTicker: 'KXMVE-1',
    sport: 'Other Sports',
    isSport: true,
    source: 'fallback',
    comboLegs: legs.map((leg, i) => ({ ...leg, marketTicker: `KXLEG-${i}` })),
  });
  const parlayBet = (status: BetRow['status']): BetRow =>
    bet({ market_ticker: 'KXMVE-1', status, open_qty_cc: 0, realized_pnl_micro: status.endsWith('win') ? 5_000_000 : -5_000_000 });
  const threeLegs = parlay([
    { side: 'no', text: 'Leg A' },
    { side: 'yes', text: 'Leg B' },
    { side: 'yes', text: 'Leg C' },
  ]);

  it('fills each leg of a lost parlay by its own result', () => {
    const e = settlementEmbed(parlayBet('settled_loss'), threeLegs, ['hit', 'miss', null], DOTS).embeds![0]!;
    expect(e.description!.split('\n')).toEqual([
      '<:pick_hit:2> **NO** · Leg A',
      '<:pick_miss:3> **YES** · Leg B',
      '<:pick_open:4> **YES** · Leg C',
    ]);
  });

  it('fills the legs of a won parlay', () => {
    const e = settlementEmbed(parlayBet('settled_win'), threeLegs, ['hit', 'hit', 'hit'], DOTS).embeds![0]!;
    expect(dotsOf(e)).toEqual([DOTS.hit, DOTS.hit, DOTS.hit]);
  });

  it.each(['settled_win', 'settled_loss'] as const)('uses gray dots on a %s parlay with no readable leg results', (status) => {
    const e = settlementEmbed(parlayBet(status), threeLegs, undefined, DOTS).embeds![0]!;
    expect(dotsOf(e)).toEqual([DOTS.open, DOTS.open, DOTS.open]);
  });

  it.each(['voided', 'closed_early_win', 'closed_early_loss'] as const)('never shows a hit or a miss on a %s parlay', (status) => {
    const e = settlementEmbed(parlayBet(status), threeLegs, ['hit', 'miss', 'hit'], DOTS).embeds![0]!;
    expect(dotsOf(e)).toEqual([DOTS.open, DOTS.open, DOTS.open]);
  });

  it.each([
    ['settled_win', 'hit'],
    ['settled_loss', 'miss'],
    ['voided', 'open'],
    ['closed_early_win', 'open'],
    ['closed_early_loss', 'open'],
  ] as const)('gives a single %s bet the %s dot on either side', (status, dot) => {
    for (const side of ['yes', 'no'] as const) {
      const e = settlementEmbed(bet({ status, side }), market, undefined, DOTS).embeds![0]!;
      expect(e.description).toMatch(new RegExp(`^${DOTS[dot]} \\*\\*${side.toUpperCase()}\\*\\* · `));
    }
  });

  it('never cuts an image tag in half on a long parlay', () => {
    const long = parlay(Array.from({ length: 60 }, () => ({ side: 'yes' as const, text: 'x'.repeat(100) })));
    const id = '1234567890123456789';
    const dots = {
      placed: `<:pick_placed:${id}>`,
      hit: `<:pick_hit:${id}>`,
      miss: `<:pick_miss:${id}>`,
      open: `<:pick_open:${id}>`,
    };
    const placed = newBetEmbed(bet({ market_ticker: 'KXMVE-1' }), long, { dots }).embeds![0]!.description!;
    const lost = settlementEmbed(parlayBet('settled_loss'), long, ['miss', ...Array(59).fill('hit')], dots).embeds![0]!.description!;
    for (const description of [placed, lost]) {
      expect(description.length).toBeLessThanOrEqual(4096);
      const picks = description.split('\n\n')[0]!.split('\n');
      expect(picks.length).toBeGreaterThan(10);
      expect(picks.at(-1)).toMatch(/^\u2026and \d+ more$/);
      for (const line of picks.slice(0, -1)) expect(line).toMatch(/^<:pick_(placed|hit|miss):\d{19}> \*\*YES\*\* · x{100}$/);
    }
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

describe('lists with uploaded dots', () => {
  it('never cuts an image tag in half', () => {
    const tag = '<:pick_placed:1234567890123456789>';
    const dots = { ...DOTS, placed: tag };
    const tickers = Array.from({ length: 80 }, (_, i) => `MKT-${i}-${'X'.repeat(i)}`);
    const summary = importSummaryEmbed('TJ', tickers.map((ticker) => ({ ticker, side: 'no', qtyCc: 100, costMicro: 1 })), new Map(), dots);
    const active = userBetsEmbed('TJ', tickers.map((market_ticker) => bet({ market_ticker })), new Map(), undefined, dots);
    for (const { description } of [summary.embeds![0]!, active.embeds![0]!]) {
      expect(description!.length).toBeLessThanOrEqual(4096);
      expect(description).toMatch(/\u2026and \d+ more$/);
      expect(description!.split(tag).length).toBeGreaterThan(10);
      expect(description!.replaceAll(tag, '')).not.toMatch(/[<>]/);
    }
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
    const e = importSummaryEmbed('TJ', imported, info, DOTS).embeds![0]!;
    expect(e.title).toBe("TJ's active bets are now tracked");
    const lines = e.description!.split('\n');
    expect(dotsOf(e)).toEqual([DOTS.placed, DOTS.placed]);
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
      DOTS,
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
      DOTS,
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
    const e = importSummaryEmbed('TJ', imported, new Map(), DOTS).embeds![0]!;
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
    const e = userBetsEmbed('TJ', bets, info, undefined, DOTS).embeds![0]!;

    expect(e.title).toBe("TJ's tracked bets");
    expect(e.description).toContain('**1** active');
    expect(e.description).toContain('$7.50 at stake');
    expect(e.description).toContain('**2** settled');
    expect(e.description).toContain('net +$1.43'); // (2.50-0.07) + (-1.00)
    expect(e.description).toContain('**Active**');
    expect(e.description).toContain('**Settled**');
    expect(e.description).toContain('Will the Lions beat the Packers?'); // active title via metadata
    expect(e.description).toContain('win +$2.50'); // 10 contracts payout minus $7.50 cost
    expect(e.description).toContain(`${DOTS.placed} **YES** · Lions vs Packers`);
    expect(e.description).toContain('✅ MKT-B');
    expect(e.description).toContain('❌ MKT-C');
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
      undefined,
      DOTS,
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
    const e = userBetsEmbed('TJ', bets, new Map(), { count: 40, netMicro: 12_500_000 }, DOTS).embeds![0]!;
    expect(e.description).toContain('**40** settled');
    expect(e.description).toContain('net +$12.50');
  });

  it('clips a huge bet list to the 4096-char limit and notes the remainder', () => {
    const bets: BetRow[] = Array.from({ length: 300 }, (_, i) =>
      bet({ order_id: `o${i}`, status: 'open', market_ticker: `MKT-${i}` }),
    );
    const e = userBetsEmbed('TJ', bets, new Map(), undefined, DOTS).embeds![0]!;
    expect(e.description!.length).toBeLessThanOrEqual(4096);
    expect(e.description).toContain('more');
  });
});

describe('opsAlertEmbed', () => {
  it('builds', () => {
    expect(opsAlertEmbed('reconnected').embeds![0]!.description).toBe('reconnected');
  });
});
