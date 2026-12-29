import { describe, expect, it } from 'vitest';
import {
  anyLegMark,
  isSettledParlay,
  legMark,
  legsFromStored,
  marksForStoredLegs,
  pickedSidePayoutMicro,
  tickersMissingSettlement,
  withComponentSettlements,
  yesSettlementDollarsFromComponent,
} from '../src/parlayLegs.js';
import type { ComboLeg, MarketInfo } from '../src/classify/index.js';
import type { BetRow } from '../src/db/index.js';

describe('pickedSidePayoutMicro', () => {
  it('pays the YES settlement value in micro-dollars', () => {
    expect(pickedSidePayoutMicro('yes', '1.00')).toBe(1_000_000);
    expect(pickedSidePayoutMicro('yes', '0')).toBe(0);
    expect(pickedSidePayoutMicro('yes', '0.5600')).toBe(560_000);
  });

  it('pays NO $1 minus the YES settlement value', () => {
    expect(pickedSidePayoutMicro('no', '1.00')).toBe(0);
    expect(pickedSidePayoutMicro('no', '0')).toBe(1_000_000);
    expect(pickedSidePayoutMicro('no', '0.25')).toBe(750_000);
  });

  it('returns null for a missing or unparseable value', () => {
    expect(pickedSidePayoutMicro('yes', undefined)).toBeNull();
    expect(pickedSidePayoutMicro('yes', null)).toBeNull();
    expect(pickedSidePayoutMicro('yes', '')).toBeNull();
    expect(pickedSidePayoutMicro('no', 'abc')).toBeNull();
    expect(pickedSidePayoutMicro('yes', 1)).toBeNull();
  });
});

describe('legMark', () => {
  it('marks a hit only when the picked side paid exactly $1', () => {
    expect(legMark('yes', '1')).toBe('hit');
    expect(legMark('yes', '1.000000')).toBe('hit');
    expect(legMark('no', '0')).toBe('hit');
  });

  it('marks a miss only when the picked side paid exactly $0', () => {
    expect(legMark('yes', '0')).toBe('miss');
    expect(legMark('yes', '0.00')).toBe('miss');
    expect(legMark('no', '1.00')).toBe('miss');
  });

  it('leaves a partial, missing, or unparseable value unmarked', () => {
    expect(legMark('yes', '0.50')).toBeNull();
    expect(legMark('no', '0.50')).toBeNull();
    expect(legMark('yes', undefined)).toBeNull();
    expect(legMark('no', 'n/a')).toBeNull();
  });
});

describe('marksForStoredLegs', () => {
  const stored: ComboLeg[] = [
    { side: 'yes', text: 'Mahomes 2+ passing touchdowns', marketTicker: 'KXLEG-A' },
    { side: 'yes', text: 'Chiefs moneyline', marketTicker: 'KXLEG-B' },
    { side: 'no', text: 'Over 47.5', marketTicker: 'KXLEG-C' },
  ];

  it('joins fresh settlement values to stored legs on marketTicker', () => {
    expect(
      marksForStoredLegs(stored, [
        { market_ticker: 'KXLEG-B', side: 'yes', yes_settlement_value_dollars: '0' },
        { market_ticker: 'KXLEG-A', side: 'yes', yes_settlement_value_dollars: '1.00' },
        { market_ticker: 'KXLEG-C', side: 'no', yes_settlement_value_dollars: '1.00' },
      ]),
    ).toEqual(['hit', 'miss', 'miss']);
  });

  it('leaves a stored leg unmarked when its ticker or value is missing', () => {
    expect(
      marksForStoredLegs(
        [
          { side: 'yes', text: 'No ticker' },
          { side: 'yes', text: 'Chiefs moneyline', marketTicker: 'KXLEG-B' },
        ],
        [{ market_ticker: 'KXLEG-B', yes_settlement_value_dollars: '0.40' }],
      ),
    ).toEqual([null, null]);
  });

  it('returns undefined when there are fewer than two stored legs', () => {
    expect(marksForStoredLegs([{ side: 'yes', text: 'Only one', marketTicker: 'KXLEG-A' }], [])).toBeUndefined();
    expect(marksForStoredLegs(undefined, [])).toBeUndefined();
  });
});

describe('isSettledParlay', () => {
  const market: MarketInfo = {
    marketTicker: 'KXMVE-1',
    sport: 'Other Sports',
    isSport: true,
    source: 'fallback',
    comboLegs: [
      { side: 'yes', text: 'A', marketTicker: 'KXLEG-A' },
      { side: 'no', text: 'B', marketTicker: 'KXLEG-B' },
    ],
  };

  const bet = (overrides: Partial<BetRow> = {}): Pick<BetRow, 'status' | 'market_ticker'> => ({
    status: 'settled_loss',
    market_ticker: 'KXMVE-1',
    ...overrides,
  });

  it('is true for a parlay that settled as a win or a loss', () => {
    expect(isSettledParlay(bet(), market)).toBe(true);
    expect(isSettledParlay(bet({ status: 'settled_win' }), market)).toBe(true);
    expect(isSettledParlay(bet({ market_ticker: 'KXMVE-EMPTY' }), { ...market, comboLegs: [] })).toBe(true);
  });

  it('skips voids, early closes, and single markets', () => {
    expect(isSettledParlay(bet({ status: 'voided' }), market)).toBe(false);
    expect(isSettledParlay(bet({ status: 'closed_early_loss' }), market)).toBe(false);
    expect(
      isSettledParlay(bet({ market_ticker: 'KXNFLGAME-1' }), {
        marketTicker: 'KXNFLGAME-1',
        sport: 'Football',
        isSport: true,
        source: 'tags',
      }),
    ).toBe(false);
  });
});

describe('anyLegMark', () => {
  it('is false when every value is still empty', () => {
    expect(anyLegMark(undefined)).toBe(false);
    expect(anyLegMark([null, null])).toBe(false);
    expect(anyLegMark(['hit', null])).toBe(true);
  });
});

describe('yesSettlementDollarsFromComponent', () => {
  it('prefers the dollar string and maps a yes/no result when that field is empty', () => {
    expect(yesSettlementDollarsFromComponent({ settlement_value_dollars: '0.0000', result: 'yes' })).toBe('0.0000');
    expect(yesSettlementDollarsFromComponent({ result: 'yes' })).toBe('1');
    expect(yesSettlementDollarsFromComponent({ result: 'no' })).toBe('0');
    expect(yesSettlementDollarsFromComponent({ result: '' })).toBeNull();
    expect(yesSettlementDollarsFromComponent({ settlement_value_dollars: '0.40', result: 'scalar' })).toBe('0.40');
  });
});

describe('tickersMissingSettlement', () => {
  const stored: ComboLeg[] = [
    { side: 'yes', text: 'A', marketTicker: 'KXLEG-A' },
    { side: 'no', text: 'B', marketTicker: 'KXLEG-B' },
  ];

  it('lists stored tickers whose parlay leg has no settlement value', () => {
    expect(
      tickersMissingSettlement(stored, [
        { market_ticker: 'KXLEG-A', side: 'yes' },
        { market_ticker: 'KXLEG-B', side: 'no', yes_settlement_value_dollars: '1.00' },
      ]),
    ).toEqual(['KXLEG-A']);
  });

  it('lists nothing when every stored leg already has a value', () => {
    expect(
      tickersMissingSettlement(stored, [
        { market_ticker: 'KXLEG-A', yes_settlement_value_dollars: '0' },
        { market_ticker: 'KXLEG-B', yes_settlement_value_dollars: '1' },
      ]),
    ).toEqual([]);
  });
});

describe('withComponentSettlements', () => {
  it('fills a live parlay payload that omitted yes_settlement_value_dollars', () => {
    const filled = withComponentSettlements(
      [
        { market_ticker: 'KXLEG-A', side: 'yes' },
        { market_ticker: 'KXLEG-B', side: 'no' },
        { market_ticker: 'KXLEG-C', side: 'yes' },
      ],
      [
        { ticker: 'KXLEG-A', settlement_value_dollars: '1.0000', result: 'yes' },
        { ticker: 'KXLEG-B', settlement_value_dollars: '1.0000', result: 'yes' },
        { ticker: 'KXLEG-C', result: '' },
      ],
    );
    expect(filled.map((leg) => leg.yes_settlement_value_dollars)).toEqual(['1.0000', '1.0000', undefined]);
    expect(
      marksForStoredLegs(
        [
          { side: 'yes', text: 'A', marketTicker: 'KXLEG-A' },
          { side: 'no', text: 'B', marketTicker: 'KXLEG-B' },
          { side: 'yes', text: 'C', marketTicker: 'KXLEG-C' },
        ],
        filled,
      ),
    ).toEqual(['hit', 'miss', null]);
  });

  it('keeps a settlement value the parlay read already returned', () => {
    expect(
      withComponentSettlements(
        [{ market_ticker: 'KXLEG-A', yes_settlement_value_dollars: '0' }],
        [{ ticker: 'KXLEG-A', settlement_value_dollars: '1.0000', result: 'yes' }],
      ),
    ).toEqual([{ market_ticker: 'KXLEG-A', yes_settlement_value_dollars: '0' }]);
  });
});

describe('legsFromStored', () => {
  it('rebuilds tickers when the parlay payload has no legs', () => {
    expect(
      legsFromStored([
        { side: 'yes', text: 'A', marketTicker: 'KXLEG-A' },
        { side: 'no', text: 'B' },
      ]),
    ).toEqual([{ market_ticker: 'KXLEG-A', side: 'yes' }]);
  });
});
