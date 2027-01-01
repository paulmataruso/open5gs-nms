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
  function host(state: Record<string, { enabled: boolean; active: boolean }>, reverse: Record<string, string>) {
    const calls: string[][] = [];
    const run = async (a: string[]): Promise<{ stdout: string }> => {
      calls.push(a);
      if (a[0] === 'list-dependencies') return { stdout: reverse[a[a.length - 1]] ?? '' };
      const s = state[a[1]];
      if (a[0] === 'is-enabled') { if (s?.enabled) return { stdout: 'enabled\n' }; throw new Error('disabled'); }
      if (a[0] === 'is-active') { if (s?.active) return { stdout: 'active\n' }; throw new Error('inactive'); }
      if (a[0] === 'start') { state[a[1]].active = true; return { stdout: '' }; }
      return { stdout: '' };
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
    await enableAndStartBind(async (a) => { calls.push(a); });
    expect(calls).toEqual([['enable', '--now', 'named']]);
  });
  it('falls back to bind9 where that is the real unit', async () => {
    const calls: string[][] = [];
    await enableAndStartBind(async (a) => { calls.push(a); if (a[2] === 'named') throw new Error('no such unit'); });
    expect(calls).toEqual([['enable', '--now', 'named'], ['enable', '--now', 'bind9']]);
  });
});
