/**
 * What a card says for markets exactly as Kalshi sends them. The payloads in
 * test/fixtures/kalshi/ were recorded from the live API, never written by hand: cards
 * have been wrong again and again because a test's invented payload had a field, or
 * wording, that the real one does not.
 *
 * To add a case: npm run record:market -- <TICKER> <file-name>, then add the line here.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { Classifier, type MarketInfo } from '../src/classify/index.js';
import { BetTrackerDb, type BetRow } from '../src/db/index.js';
import { newBetEmbed, settlementEmbed } from '../src/discord/embeds.js';
import { FALLBACK_DOTS } from '../src/discord/pickDots.js';
import type { GetEventResponse, GetMarketResponse, GetSeriesResponse } from '../src/kalshi/types.js';
import { marksForStoredLegs, tickersMissingSettlement, withComponentSettlements } from '../src/parlayLegs.js';

const DIR = 'test/fixtures/kalshi';

/** The pick lines of the new-bet card, one per leg. Read them as a bettor would. */
const YES = `${FALLBACK_DOTS.placed} **YES** \u00b7`;
const NO = `${FALLBACK_DOTS.placed} **NO** \u00b7`;
const CARDS: Record<string, string[]> = {
  'btc-15-minutes': [`${YES} BTC 15 min \u00b7 $49,214.24 target \u00b7 BTC price up in next 15 mins? \u00b7 Dec 24 - 7:00PM EST to 7:15PM EST`],
  'epl-winner': [`${YES} Chelsea vs Aston Villa \u00b7 Chelsea wins \u00b7 no extra time or penalties`],
  'nba-player-points': [`${YES} Philadelphia vs Los Angeles L: Points \u00b7 Adem Bona: 15+ points`],
  'nfl-1st-half-spread': [`${YES} New York G vs Detroit: 1st Half Spread \u00b7 New York G wins 1H by over 7.5 points?`],
  'nfl-1st-half-total': [`${YES} New York G vs Detroit: 1st Half Total \u00b7 Will there be over 42.5 1H points scored?`],
  'nfl-total': [`${YES} Denver vs Las Vegas: Total Points \u00b7 Full Game: over 80.5 points scored?`],
  'nfl-winner': [`${YES} New England vs Kansas City \u00b7 New England wins`],
  'parlay-lost-crypto': [
    `${NO} BNB 15 min \u00b7 $463.71 target \u00b7 BNB price up in next 15 mins? \u00b7 Dec 24 - 7:00PM EST to 7:15PM EST`,
    `${YES} ETH 15 min \u00b7 $1,560.67 target \u00b7 ETH price up in next 15 mins? \u00b7 Dec 24 - 7:00PM EST to 7:15PM EST`,
    `${YES} SOL 15 min \u00b7 $61.1910 target \u00b7 SOL price up in next 15 mins? \u00b7 Dec 24 - 7:00PM EST to 7:15PM EST`,
  ],
  'parlay-lost-sports': [
    `${YES} San Diego St. vs UNLV \u00b7 San Diego St. wins`,
    `${NO} San Diego St. vs UNLV: Total Points \u00b7 Full Game: Over 52.5 points scored`,
    `${YES} XRP 15 min \u00b7 $0.8113 target \u00b7 XRP price up in next 15 mins? \u00b7 Dec 24 - 7:00PM EST to 7:15PM EST`,
  ],
};

function open(name: string) {
  const recording = JSON.parse(readFileSync(`${DIR}/${name}.json`, 'utf8')) as Record<string, unknown>;
  const get = async <T>(path: string): Promise<T> => {
    if (!(path in recording)) throw new Error(`Kalshi API 404 on ${path}`);
    return structuredClone(recording[path]) as T;
  };
  const client = {
    getMarket: (t: string) => get<GetMarketResponse>(`/markets/${t}`),
    getEvent: (t: string) => get<GetEventResponse>(`/events/${t}`),
    getSeries: (t: string) => get<GetSeriesResponse>(`/series/${t}`),
  };
  const ticker = Object.keys(recording)[0]!.replace('/markets/', '');
  return { client, ticker };
}

/** Through the real database, so a field the cache drops is missing from the card too. */
async function classify(name: string): Promise<{ market: MarketInfo; ticker: string; client: ReturnType<typeof open>['client'] }> {
  const { client, ticker } = open(name);
  const db = new BetTrackerDb(':memory:');
  await new Classifier(client, db).classifyMarket(ticker);
  const market = db.getMarketInfo(ticker);
  if (!market) throw new Error(`${ticker} was not cached`);
  return { market, ticker, client };
}

function bet(ticker: string, status: BetRow['status']): BetRow {
  return {
    order_id: 'o1', user_name: 'TJ', market_ticker: ticker, side: 'yes', qty_cc: 1000, open_qty_cc: 0,
    cost_micro: 5_000_000, fees_micro: 0, realized_pnl_micro: -5_000_000, status, first_fill_ts_ms: 1, last_fill_ts_ms: 1,
    posted_at: null, result_posted_at: null, settled_at: null, created_at: 1,
  };
}

describe('cards for recorded Kalshi markets', () => {
  const names = readdirSync(DIR).map((file) => file.replace('.json', ''));

  it.each(names)('%s', async (name) => {
    const { market, ticker } = await classify(name);
    const picks = newBetEmbed(bet(ticker, 'open'), market).embeds![0]!.description!.split('\n\n')[0]!;
    expect(picks.split('\n')).toEqual(CARDS[name]);
  });

  it.each([
    ['parlay-lost-crypto', ['hit', 'miss', 'miss']],
    ['parlay-lost-sports', ['open', 'open', 'miss']], // the football game had not finished
  ] as const)('%s marks each leg from what Kalshi sends for a settled parlay', async (name, expected) => {
    const { market, ticker, client } = await classify(name);
    const legs = (await client.getMarket(ticker)).market.mve_selected_legs;
    const missing = tickersMissingSettlement(market.comboLegs, legs);
    const components = await Promise.all(missing.map(async (t) => (await client.getMarket(t)).market));
    const marks = marksForStoredLegs(market.comboLegs, withComponentSettlements(legs, components));
    const card = settlementEmbed(bet(ticker, 'settled_loss'), market, marks).embeds![0]!.description!;
    expect(card.split('\n').map((line) => line.split(' ')[0])).toEqual(expected.map((dot) => FALLBACK_DOTS[dot]));
  });
});
