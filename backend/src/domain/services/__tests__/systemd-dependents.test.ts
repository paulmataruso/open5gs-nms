import { parseReverseDependencies, startStoppedDependents } from '../systemd-dependents';
import { enableAndStartBind } from '../../../interfaces/rest/bind-controller';

// `systemctl list-dependencies --reverse --plain --no-legend osmo-stp.service`
// on a configured host (2027-01-01).
const STP_REVERSE = 'osmo-stp.service\n  osmo-bsc.service\n  osmo-hnbgw.service\n  multi-user.target\n  graphical.target\n';

describe('parseReverseDependencies', () => {
  it('keeps services and drops targets and tree glyphs', () => {
    expect(parseReverseDependencies(STP_REVERSE)).toEqual(['osmo-stp.service', 'osmo-bsc.service', 'osmo-hnbgw.service']);
    expect(parseReverseDependencies('x.service\n\u251c\u2500osmo-hnodeb.service\n')).toEqual(['x.service', 'osmo-hnodeb.service']);
  });
});

describe('startStoppedDependents', () => {
  // SMS Stop took osmo-hnbgw and osmo-sip-connector down (Requires=), and SMS
  // Start used to leave them down.
  function host(state: Record<string, { enabled: boolean; active: boolean }>, reverse: Record<string, string>): { run: (a: string[]) => Promise<{ stdout: string }>; calls: string[][] } {
    const calls: string[][] = [];
    const run = (a: string[]): Promise<{ stdout: string }> => {
      calls.push(a);
      if (a[0] === 'list-dependencies') return Promise.resolve({ stdout: reverse[a[a.length - 1]] ?? '' });
      const s = state[a[1]];
      if (a[0] === 'is-enabled') return s?.enabled ? Promise.resolve({ stdout: 'enabled\n' }) : Promise.reject(new Error('disabled'));
      if (a[0] === 'is-active') return s?.active ? Promise.resolve({ stdout: 'active\n' }) : Promise.reject(new Error('inactive'));
      if (a[0] === 'start') state[a[1]].active = true;
      return Promise.resolve({ stdout: '' });
    };
    return { run, calls };
  }
  it('starts enabled dependents that the stop took down', async () => {
    const state = {
      'osmo-hnbgw.service': { enabled: true, active: false },
      'osmo-bsc.service': { enabled: true, active: true },
      'osmo-sip-connector.service': { enabled: true, active: false },
    };
    const { run } = host(state, {
      'osmo-stp.service': STP_REVERSE,
      'osmo-msc.service': 'osmo-msc.service\n  osmo-sip-connector.service\n  multi-user.target\n',
    });
    const started = await startStoppedDependents(['osmo-stp', 'osmo-hlr', 'osmo-msc'], run);
    expect(started.sort()).toEqual(['osmo-hnbgw.service', 'osmo-sip-connector.service']);
  });
  it('follows the chain: SMS Stop also took osmo-hnodeb down through osmo-hnbgw', async () => {
    // Measured on VM140 after the fix above: Start brought osmo-hnbgw back but
    // not osmo-hnodeb (Requires=osmo-hnbgw), because the reverse listing is
    // direct-only.
    const state = {
      'osmo-hnbgw.service': { enabled: true, active: false },
      'osmo-hnodeb.service': { enabled: true, active: false },
      'osmo-bsc.service': { enabled: true, active: true },
    };
    const { run } = host(state, {
      'osmo-stp.service': STP_REVERSE,
      'osmo-hnbgw.service': 'osmo-hnbgw.service\n  osmo-hnodeb.service\n  multi-user.target\n',
    });
    const started = await startStoppedDependents(['osmo-stp'], run);
    expect(started).toEqual(['osmo-hnbgw.service', 'osmo-hnodeb.service']);
  });
  it('does not descend through a disabled dependent', async () => {
    const state = { 'osmo-hnbgw.service': { enabled: false, active: false }, 'osmo-hnodeb.service': { enabled: true, active: false } };
    const { run, calls } = host(state, {
      'osmo-stp.service': STP_REVERSE,
      'osmo-hnbgw.service': 'osmo-hnbgw.service\n  osmo-hnodeb.service\n',
    });
    expect(await startStoppedDependents(['osmo-stp'], run)).toEqual([]);
    expect(calls.some(c => c[0] === 'list-dependencies' && c[c.length - 1] === 'osmo-hnbgw.service')).toBe(false);
  });
  it('leaves a dependent an operator disabled alone, and never restarts the module\'s own units', async () => {
    const state = { 'osmo-hnodeb.service': { enabled: false, active: false }, 'osmo-hnbgw.service': { enabled: true, active: false } };
    const { run, calls } = host(state, { 'osmo-hnbgw.service': 'osmo-hnbgw.service\n  osmo-hnodeb.service\n' });
    expect(await startStoppedDependents(['osmo-hnbgw'], run)).toEqual([]);
    expect(calls.some(c => c[0] === 'start')).toBe(false);
  });
});

describe('enableAndStartBind', () => {
  // Ubuntu 24.04: bind9.service is an alias and systemd refuses to enable it.
  it('enables the real unit, named, first', async () => {
    const calls: string[][] = [];
    await enableAndStartBind((a) => { calls.push(a); return Promise.resolve(); });
    expect(calls).toEqual([['enable', '--now', 'named']]);
  });
  it('falls back to bind9 where that is the real unit', async () => {
    const calls: string[][] = [];
    await enableAndStartBind((a) => { calls.push(a); return a[2] === 'named' ? Promise.reject(new Error('no such unit')) : Promise.resolve(); });
    expect(calls).toEqual([['enable', '--now', 'named'], ['enable', '--now', 'bind9']]);
  });
});
