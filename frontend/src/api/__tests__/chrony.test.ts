import { describe, it, expect } from 'vitest';
import { parseChronycAge, isNtpClient, recentNtpClients, CHRONY_RECENT_SECONDS, type ChronyClient } from '../chrony';

const client = (o: Partial<ChronyClient>): ChronyClient => ({
  hostname: 'h', ntpRequests: 5, ntpDropped: 0, ntpInterval: '6', ntpLast: '1m', ...o,
});

describe('chrony helpers', () => {
  it('parseChronycAge handles compound, single-unit and bare forms', () => {
    expect(parseChronycAge('2d5h30m')).toBe(2 * 86400 + 5 * 3600 + 30 * 60);
    expect(parseChronycAge('3h')).toBe(10800);
    expect(parseChronycAge('45s')).toBe(45);
  });

  it('parseChronycAge treats "-" and empty as never, but bare "0" as a real age', () => {
    // "0" means heard within the last second: the newest client, not an unknown one.
    expect(parseChronycAge('-')).toBeNull();
    expect(parseChronycAge('')).toBeNull();
    expect(parseChronycAge('0')).toBe(0);
    expect(parseChronycAge('120')).toBe(120);
    expect(parseChronycAge('garbage')).toBeNull();
  });

  it('exposes a one hour recency window', () => {
    expect(CHRONY_RECENT_SECONDS).toBe(3600);
  });

  it('isNtpClient excludes command-mode rows such as our own chronyc poll', () => {
    expect(isNtpClient(client({ ntpRequests: 0 }))).toBe(false);
    expect(isNtpClient(client({ ntpRequests: 1 }))).toBe(true);
  });

  it('recentNtpClients drops non-clients and stale rows, newest first, unknown age first', () => {
    const rows = [
      client({ hostname: 'old', ntpLast: '5h' }),
      client({ hostname: 'mid', ntpLast: '30m' }),
      client({ hostname: 'new', ntpLast: '10s' }),
      client({ hostname: 'localhost', ntpRequests: 0, ntpLast: '-' }),
      client({ hostname: 'unknown', ntpLast: '-' }),
    ];
    expect(recentNtpClients(rows).map((c) => c.hostname)).toEqual(['unknown', 'new', 'mid']);
  });

  it('recentNtpClients honours a custom window', () => {
    const rows = [client({ hostname: 'a', ntpLast: '10m' }), client({ hostname: 'b', ntpLast: '30s' })];
    expect(recentNtpClients(rows, 60).map((c) => c.hostname)).toEqual(['b']);
  });
});
