import { describe, expect, it } from 'vitest';
import {
  centsToMicro,
  formatCc,
  formatMicroUsd,
  parseCountToCc,
  parseDollarsToMicro,
  proportionalShare,
} from '../src/money.js';

describe('parseDollarsToMicro', () => {
  it('parses standard prices', () => {
    expect(parseDollarsToMicro('0.75')).toBe(750_000);
    expect(parseDollarsToMicro('0.750')).toBe(750_000);
    expect(parseDollarsToMicro('1')).toBe(1_000_000);
    expect(parseDollarsToMicro('0')).toBe(0);
  });
  it('parses 6-decimal subpenny prices exactly', () => {
    expect(parseDollarsToMicro('0.5600')).toBe(560_000);
    expect(parseDollarsToMicro('0.123456')).toBe(123_456);
    expect(parseDollarsToMicro('12.000001')).toBe(12_000_001);
  });
  it('parses negatives and rejects junk', () => {
    expect(parseDollarsToMicro('-0.34')).toBe(-340_000);
    expect(() => parseDollarsToMicro('abc')).toThrow();
    expect(() => parseDollarsToMicro('1.2345678')).toThrow(); // >6 decimals, non-zero
    expect(parseDollarsToMicro('1.2345600')).toBe(1_234_560); // trailing zeros ok
  });
});

describe('parseCountToCc', () => {
  it('parses contract counts', () => {
    expect(parseCountToCc('278.00')).toBe(27_800);
    expect(parseCountToCc('2.50')).toBe(250);
    expect(parseCountToCc('10')).toBe(1_000);
    expect(parseCountToCc('0.01')).toBe(1);
  });
});

describe('formatting', () => {
  it('formats micro-dollars', () => {
    expect(formatMicroUsd(750_000)).toBe('$0.75');
    expect(formatMicroUsd(-12_340_000)).toBe('-$12.34');
    expect(formatMicroUsd(0)).toBe('$0.00');
  });
  it('formats centi-contracts', () => {
    expect(formatCc(27_800)).toBe('278');
    expect(formatCc(250)).toBe('2.50');
  });
  it('converts cents', () => {
    expect(centsToMicro(56)).toBe(560_000);
  });
});

describe('proportionalShare', () => {
  it('splits cost proportionally with rounding', () => {
    // cost 1_000_000 micro over 300 cc, close 100 cc -> 333_333
    expect(proportionalShare(1_000_000, 100, 300)).toBe(333_333);
    expect(proportionalShare(1_000_000, 300, 300)).toBe(1_000_000);
    expect(proportionalShare(0, 100, 300)).toBe(0);
    expect(proportionalShare(1_000_000, 0, 300)).toBe(0);
  });
});
