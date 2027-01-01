import * as fs from 'fs';
import * as path from 'path';
import { cleanupAfterStoppedProvisioning, isSessionStopped } from '../validation-controller';

// Live failure this pins: a session stopped while its srsRAN image was still
// building later hit its error path and deleted "its" IMSIs -- which a newer
// session had been allocated in the meantime, so the running session's 5G UEs
// were rejected with "Cannot find SUPI".
describe('a provisioning task that outlives its session', () => {
  it('treats stopping and stopped as stopped', () => {
    expect(isSessionStopped({ status: 'stopping' })).toBe(true);
    expect(isSessionStopped({ status: 'stopped' })).toBe(true);
    expect(isSessionStopped({ status: 'provisioning' })).toBe(false);
    expect(isSessionStopped({ status: 'running' })).toBe(false);
  });

  it('undoes only containers and interfaces it created', async () => {
    const killed: string[] = []; const ifaces: string[] = [];
    const session = { containers: ['ue-val-5g-s1'], dummyInterfaces: ['val-gnb-s1'] };
    await cleanupAfterStoppedProvisioning(session, {
      kill: (n) => { killed.push(n); return Promise.resolve(); },
      deleteIface: (n) => { ifaces.push(n); return Promise.resolve(); },
    });
    expect(killed).toEqual(['ue-val-5g-s1']);
    expect(ifaces).toEqual(['val-gnb-s1']);
    expect(session.containers).toEqual([]);
  });

  it('the provisioning error path checks for a stop BEFORE deleting any subscriber', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../validation-controller.ts'), 'utf-8');
    const start = src.indexOf("step(session, `Session ${sessionId} starting provisioning`");
    expect(start).toBeGreaterThan(0);
    const catchAt = src.indexOf('} catch (err) {', src.indexOf("session.status = 'running';", start));
    const block = src.slice(catchAt, src.indexOf('})();', catchAt));
    const guard = block.indexOf('if (isSessionStopped(session))');
    const del = block.indexOf('safeDeleteTestImsi(');
    expect(guard).toBeGreaterThan(0);
    expect(del).toBeGreaterThan(guard);
    expect(block.slice(guard, block.indexOf('return;', guard))).not.toContain('safeDeleteTestImsi');
  });

  it('checks for a stop before launching each container and before going running', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '../validation-controller.ts'), 'utf-8');
    for (const marker of ['Starting 5G container: ${name}', 'Starting 4G container: ${name}', "session.status = 'running';\n        step(session, 'All containers running"]) {
      const at = src.indexOf(marker);
      expect(at).toBeGreaterThan(0);
      expect(src.slice(src.lastIndexOf('\n', src.lastIndexOf('\n', at) - 1), at)).toContain('throwIfStopped(session);');
    }
  });
});
