/**
 * arping runs on the HOST through nsenter. A host without iputils-arping used
 * to be invisible: nsenter itself exists, so the failure was exit 127, not the
 * ENOENT this code checked for, and the probe silently fell back to the
 * neighbour table without reporting arping as unavailable.
 */
const calls: string[][] = [];
let hostHasArping = false;
let aptWorks = true;

jest.mock('../dummy-interface', () => {
  const actual = jest.requireActual('../dummy-interface');
  const missing = (bin: string) => Object.assign(new Error(`nsenter: failed to execute ${bin}: No such file or directory`),
    { code: 127, stdout: '', stderr: `nsenter: failed to execute ${bin}: No such file or directory\n` });
  return {
    ...actual,
    nsenter: jest.fn(async (cmd: string, args: string[]) => {
      calls.push([cmd, ...args]);
      if (cmd === 'sh' && args[1] === 'command -v arping') {
        if (hostHasArping) return { stdout: '/usr/sbin/arping\n', stderr: '' };
        throw Object.assign(new Error('exit 1'), { code: 1, stdout: '', stderr: '' });
      }
      if (cmd === 'sh' && args[1].includes('apt-get install')) { if (aptWorks) hostHasArping = true; return { stdout: '', stderr: '' }; }
      if (cmd === 'arping') { if (!hostHasArping) throw missing('arping'); return { stdout: 'Sent 2 probes\nReceived 0 response(s)\n', stderr: '' }; }
      if (cmd === 'ip') return { stdout: '', stderr: '' };
      throw missing(cmd);
    }),
  };
});

import { HostLivenessRunner, ensureHostArping, probeToolMissing } from '../secondary-address';

beforeEach(() => { calls.length = 0; hostHasArping = false; aptWorks = true; });

describe('probeToolMissing', () => {
  it('recognises nsenter\'s exit 127 as well as a spawn ENOENT', () => {
    expect(probeToolMissing({ code: 127 })).toBe(true);
    expect(probeToolMissing({ code: 'ENOENT' })).toBe(true);
    expect(probeToolMissing({ code: 1, stderr: 'nsenter: failed to execute arping: No such file or directory' })).toBe(true);
    expect(probeToolMissing({ code: 1, stderr: '' })).toBe(false);
  });
});

describe('HostLivenessRunner without arping on the host', () => {
  it('reports arping unavailable instead of hiding the fallback', async () => {
    const r = new HostLivenessRunner('eth0');
    await r.arping('192.0.2.9');
    expect(r.unavailable.has('arping')).toBe(true);
  });
});

describe('ensureHostArping', () => {
  it('installs iputils-arping on the host when missing', async () => {
    expect(await ensureHostArping()).toBe('installed');
    expect(calls.some(c => c[0] === 'sh' && c[2].includes('apt-get install -y -q iputils-arping'))).toBe(true);
    const r = new HostLivenessRunner('eth0');
    await r.arping('192.0.2.9');
    expect(r.unavailable.has('arping')).toBe(false);
  });
  it('does nothing when present, and reports a failed install', async () => {
    hostHasArping = true;
    expect(await ensureHostArping()).toBe('present');
    expect(calls.some(c => c[2]?.includes('apt-get'))).toBe(false);
    hostHasArping = false; aptWorks = false;
    expect(await ensureHostArping()).toBe('unavailable');
  });
});
