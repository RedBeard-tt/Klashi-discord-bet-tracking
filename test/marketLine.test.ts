import { describe, expect, it } from 'vitest';
import { describeMarket, lineNoteFromRules, looksLikeTicker } from '../src/marketLine.js';

describe('describeMarket', () => {
  it('keeps the half on a moneyline and names the opponent, without the slate date', () => {
    const line = describeMarket({
      eventTitle: 'Charlotte vs Phoenix: 1st Half Winner',
      eventSubTitle: 'CHA vs PHX (Nov 12)',
      marketTitle: 'Phoenix wins the 1st half',
      yesSubTitle: 'Phoenix',
      scope: '1st Half Winner',
    });
    expect(line).toContain('Charlotte vs Phoenix');
    expect(line).toContain('1st half');
    expect(line).not.toContain('Nov 12');
    expect(line.match(/Phoenix/g)).toHaveLength(2);
  });

  it('does not repeat the period-less spread line', () => {
    const line = describeMarket({
      eventTitle: 'Pittsburgh vs Cincinnati: 1st Half Spread',
      marketTitle: 'Pittsburgh wins 1H by over 7.5 points?',
      yesSubTitle: 'Pittsburgh wins by over 7.5 points',
      scope: '1st Half Spread',
    });
    expect(line).toContain('wins 1H by over 7.5');
    expect(line).not.toContain('wins by over 7.5 points');
  });

  it('keeps the stat on a player prop and drops the shorter label', () => {
    const line = describeMarket({
      eventTitle: 'Orlando vs Sacramento: Points',
      marketTitle: "De'Andre Hunter: 25+ points",
      yesSubTitle: "De'Andre Hunter: 25+",
      scope: 'Player Points',
    });
    expect(line).toContain('25+ points');
    expect(line).not.toContain('25+ ·');
    expect(line.match(/25\+/g)).toHaveLength(1);
  });

  it('keeps a double-double, a first touchdown, and a head-to-head from the title', () => {
    expect(
      describeMarket({
        eventTitle: 'Oklahoma City vs Portland: Double Double',
        marketTitle: 'Sidy Cissoko: Double Double',
        yesSubTitle: 'Sidy Cissoko',
        scope: 'Double Double',
      }),
    ).toContain('Double Double');

    const td = describeMarket({
      eventTitle: 'Seattle vs Las Vegas: 1st Touchdown',
      marketTitle: 'Emanuel Wilson: 1st Touchdown',
      yesSubTitle: 'Emanuel Wilson',
      scope: 'First TD',
    });
    expect(td).toContain('1st Touchdown');
    expect(td).not.toContain('First TD');

    expect(
      describeMarket({
        eventTitle: 'Head-to-Head Passing Yards: Darnold vs Nix',
        marketTitle: 'Sam Darnold records more passing yards than Bo Nix',
        yesSubTitle: 'Sam Darnold',
        scope: 'H2H Passing Yards',
      }),
    ).toContain('more passing yards than Bo Nix');
  });

  it('treats an abbreviated scope as the stat the title already names', () => {
    const line = describeMarket({
      eventTitle: 'Oklahoma City vs Portland',
      marketTitle: 'Robert Williams III: 20+ combined points, rebounds, and assists',
      scope: 'Pts + Reb + Ast',
    });
    expect(line).toContain('points, rebounds, and assists');
    expect(line).not.toContain('Pts + Reb + Ast');

    const yards = describeMarket({
      eventTitle: 'Pittsburgh vs Cincinnati',
      marketTitle: 'Aaron Rodgers: 375+ passing yards',
      scope: 'Passing Yds',
    });
    expect(yards).toContain('375+ passing yards');
    expect(yards).not.toContain('Passing Yds');
  });

  it('adds the scope when the title is only the team', () => {
    const line = describeMarket({
      eventTitle: 'Charlotte vs Phoenix',
      marketTitle: 'Phoenix',
      yesSubTitle: 'Phoenix',
      scope: '1st Quarter Winner',
    });
    expect(line).toContain('1st Quarter Winner');
    expect(line).toContain('Charlotte vs Phoenix');
  });

  it('does not stamp Game onto a full-game moneyline', () => {
    const line = describeMarket({
      eventTitle: 'Cincinnati vs Washington',
      marketTitle: 'Washington wins',
      yesSubTitle: 'Washington',
      scope: 'Game',
    });
    expect(line).toBe('Cincinnati vs Washington · Washington wins');
  });

  it('adds overtime and soccer extra-time notes the titles omit', () => {
    expect(
      describeMarket({
        eventTitle: 'Pittsburgh vs Cincinnati: 2nd Half Winner',
        marketTitle: 'Will Pittsburgh win the 2nd Half?',
        yesSubTitle: 'Pittsburgh',
        lineNote: 'including overtime',
      }),
    ).toContain('including overtime');

    expect(
      describeMarket({
        eventTitle: 'St. Louis vs Utah: 3rd Period Winner',
        marketTitle: 'Utah wins the 3rd period',
        lineNote: 'excluding overtime',
      }),
    ).toContain('excluding overtime');

    expect(
      describeMarket({
        eventTitle: 'Brentford vs Everton',
        marketTitle: 'Everton wins',
        yesSubTitle: 'Everton',
        scope: 'Game',
        lineNote: 'no extra time or penalties',
      }),
    ).toContain('no extra time or penalties');
  });

  it('does not repeat a clock note the title already states', () => {
    const line = describeMarket({
      eventTitle: 'Podbrezova vs Zlate Moravce: Regulation Time Spread',
      marketTitle: 'Reg Time: Zlate Moravce wins by more than 2.5 goals?',
      lineNote: 'no extra time or penalties',
    });
    expect(line).not.toContain('no extra time');
  });

  it('keeps a crypto strike and the window, and ignores a TBD no-label', () => {
    const line = describeMarket({
      eventTitle: 'BTC 15 min · $73,675.90 target',
      eventSubTitle: 'Nov 10 - 10:30PM EST to 10:45PM EST',
      marketTitle: 'BTC price up in next 15 mins?',
      yesSubTitle: 'Target Price: $73,675.90',
    });
    expect(line).toContain('$73,675.90');
    expect(line).toContain('10:45PM');
    expect(line).not.toContain('TBD');
  });

  it('reads the rules phrases we know how to show', () => {
    expect(lineNoteFromRules('wins the 2nd Half (including overtime) of the game')).toBe('including overtime');
    expect(lineNoteFromRules('wins the 4th Quarter (excluding overtime) of the game')).toBe('excluding overtime');
    expect(lineNoteFromRules('after 90 minutes plus stoppage time (does not include extra time or penalties)')).toBe(
      'no extra time or penalties',
    );
    expect(lineNoteFromRules('If Washington wins the game, then the market resolves to Yes.')).toBe('');
  });

  it('recognizes a Kalshi ticker', () => {
    expect(looksLikeTicker('KXLEG-MISS')).toBe(true);
    expect(looksLikeTicker('KXNFL1H-26NOV15PITCIN-PIT')).toBe(true);
    expect(looksLikeTicker('Phoenix wins the 1st half')).toBe(false);
  });
});
