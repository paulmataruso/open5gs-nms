import * as fs from 'fs';
import * as path from 'path';
import { describeFailedUnits, restartUnitsAndVerify } from '../../../domain/services/systemd-dependents';
import { startSmsServices, SMS_SERVICES } from '../sms-controller';

// SMS Configure wrote the Osmocom configs and (when sgsap changed) restarted
// the MME, but never started osmo-stp/osmo-hlr/osmo-msc: on a fresh host the
// module sat configured and dark until someone pressed Start, and on a
// running one the new config did not take effect until a restart. Configure
// now enables, restarts and then CHECKS each unit.

// Every host command in this file goes through this mock; nothing reaches
// the machine running the tests.
const calls: string[][] = [];
let inactive = new Set<string>();
jest.mock('child_process', () => ({
  ...jest.requireActual<typeof import('child_process')>('child_process'),
  execFile: jest.fn((_cmd: string, args: string[], _opts: unknown, cb: (e: unknown, r?: unknown) => void) => {
    const systemctl = args.slice(args.indexOf('systemctl') + 1);
    calls.push(systemctl);
    if (systemctl[0] === 'is-active') {
      if (inactive.has(systemctl[1])) {
        cb(Object.assign(new Error('exit 3'), { stdout: 'failed\n', stderr: '' }));
        return;
      }
      cb(null, { stdout: 'active\n', stderr: '' });
      return;
    }
    cb(null, { stdout: '', stderr: '' });
  }),
}));

type Host = Record<string, { active: boolean; failsToStart?: boolean; restartError?: string }>;

function fakeHost(units: Host) {
  const log: string[][] = [];
  const run = (a: string[]): Promise<{ stdout: string }> => {
    log.push(a);
    const u = units[a[1]];
    switch (a[0]) {
      case 'restart':
        if (u?.restartError) return Promise.reject(Object.assign(new Error('exit 1'), { stderr: u.restartError }));
        if (u) u.active = !u.failsToStart;
        return Promise.resolve({ stdout: '' });
      case 'is-active':
        if (u?.active) return Promise.resolve({ stdout: 'active\n' });
        return Promise.reject(Object.assign(new Error('exit 3'), { stdout: u ? 'failed\n' : 'inactive\n' }));
      default:
        return Promise.resolve({ stdout: '' });
    }
  };
  return { run, log };
}

describe('restartUnitsAndVerify', () => {
  it('enables and restarts every unit in order, then reads back that each is active', async () => {
    const { run, log } = fakeHost({ a: { active: false }, b: { active: true } });
    const r = await restartUnitsAndVerify(['a', 'b'], run);
    expect(r.failed).toEqual([]);
    const actions = log.filter((c) => ['enable', 'restart', 'is-active'].includes(c[0])).map((c) => c.join(' '));
    expect(actions).toEqual(['enable a', 'restart a', 'enable b', 'restart b', 'is-active a', 'is-active b']);
  });

  it('reports a unit that exits after a successful restart, not success', async () => {
    const { run } = fakeHost({ a: { active: false }, b: { active: false, failsToStart: true } });
    const r = await restartUnitsAndVerify(['a', 'b'], run);
    expect(r.failed).toEqual([{ unit: 'b', state: 'failed' }]);
  });

  it('carries the restart error, and still tries the later units', async () => {
    const { run, log } = fakeHost({ a: { active: false, restartError: 'Unit a.service not found.' }, b: { active: false } });
    const r = await restartUnitsAndVerify(['a', 'b'], run);
    expect(r.failed).toEqual([{ unit: 'a', state: 'failed', error: 'Unit a.service not found.' }]);
    expect(log.some((c) => c[0] === 'restart' && c[1] === 'b')).toBe(true);
  });

  it('names each failed unit and where to look', () => {
    expect(describeFailedUnits([{ unit: 'osmo-msc', state: 'failed', error: 'boom' }]))
      .toBe('osmo-msc is failed (boom); see journalctl -u osmo-msc');
  });
});

describe('startSmsServices', () => {
  beforeEach(() => { calls.length = 0; inactive = new Set(); });

  it('brings up osmo-stp, osmo-hlr and osmo-msc through systemctl on the host', async () => {
    const r = await startSmsServices();
    expect(r.failed).toEqual([]);
    expect([...SMS_SERVICES]).toEqual(['osmo-stp', 'osmo-hlr', 'osmo-msc']);
    const restarted = calls.filter((c) => c[0] === 'restart').map((c) => c[1]);
    const enabled = calls.filter((c) => c[0] === 'enable').map((c) => c[1]);
    expect(restarted).toEqual(['osmo-stp', 'osmo-hlr', 'osmo-msc']);
    expect(enabled).toEqual(['osmo-stp', 'osmo-hlr', 'osmo-msc']);
  });

  it('reports a unit that is not active afterwards', async () => {
    inactive = new Set(['osmo-msc']);
    const r = await startSmsServices();
    expect(r.failed).toEqual([{ unit: 'osmo-msc', state: 'failed' }]);
  });
});

describe('Configure wiring', () => {
  const src = (rel: string): string => fs.readFileSync(path.resolve(__dirname, rel), 'utf-8');

  it('POST /configure starts the services after writing config and fails on a dead unit', () => {
    const controller = src('../sms-controller.ts');
    const start = controller.indexOf("router.post('/configure'");
    expect(start).toBeGreaterThan(-1);
    const body = controller.slice(start, controller.indexOf('router.post(', start + 1));
    const cfg = body.indexOf('await configureSms(');
    const up = body.indexOf('await startSmsServices()');
    expect(cfg).toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(cfg);
    expect(body.slice(up)).toMatch(/if \(failed\.length > 0\) \{[\s\S]*?res\.status\(500\)/);
  });

  it('Auto-Configuration\'s first SMS Configure starts them too', () => {
    const initial = src('../../../application/use-cases/autoconfig/module-initial-config.ts');
    const at = initial.indexOf("id: 'smsOverSgs'");
    const block = initial.slice(at, initial.indexOf("id: 'gsm'", at));
    expect(block).toMatch(/await configureSms\([\s\S]*await startSmsServices\(\)[\s\S]*if \(failed\.length > 0\) throw/);
  });
});
