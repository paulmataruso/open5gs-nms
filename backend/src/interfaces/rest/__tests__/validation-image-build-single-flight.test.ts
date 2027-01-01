// Two validation sessions started close together must not each compile the
// srsRAN image from source: the first session's build keeps running after it
// is stopped, and the host doing this is the one carrying the live core.
const pending: Array<(err: Error | null) => void> = [];
const execFile = jest.fn((_cmd: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
  pending.push((e) => cb(e, '', ''));
});
jest.mock('child_process', () => ({ ...jest.requireActual<typeof import('child_process')>('child_process'), execFile }));

import { dockerBuild } from '../validation-controller';

const builds = (): number => execFile.mock.calls.filter(c => c[0] === 'docker' && c[1][0] === 'build').length;

describe('srsRAN image build is single-flight per tag', () => {
  beforeEach(() => { execFile.mockClear(); pending.length = 0; });

  it('a second request while a build runs joins it instead of starting another', async () => {
    const a = dockerBuild('srsran4g-noavx:latest', '/app/srsran4g');
    const b = dockerBuild('srsran4g-noavx:latest', '/app/srsran4g');
    expect(builds()).toBe(1);
    pending.shift()!(null);
    await expect(Promise.all([a, b])).resolves.toEqual([undefined, undefined]);
  });

  it('a failed build is reported to every waiter and does not block a retry', async () => {
    const a = dockerBuild('img:1', '/ctx');
    const b = dockerBuild('img:1', '/ctx');
    pending.shift()!(new Error('build failed'));
    await expect(a).rejects.toThrow('build failed');
    await expect(b).rejects.toThrow('build failed');
    const c = dockerBuild('img:1', '/ctx');
    expect(builds()).toBe(2);
    pending.shift()!(null);
    await expect(c).resolves.toBeUndefined();
  });

  it('different tags build independently', () => {
    void dockerBuild('img:a', '/ctx');
    void dockerBuild('img:b', '/ctx');
    expect(builds()).toBe(2);
    pending.splice(0).forEach(f => f(null));
  });
});
