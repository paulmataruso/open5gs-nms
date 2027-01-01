import * as fs from 'fs';
import * as path from 'path';
import { routingConfigIsLive } from '../frr-controller';

const src = fs.readFileSync(path.resolve(__dirname, '../frr-controller.ts'), 'utf-8');

describe('routingConfigIsLive', () => {
  it('is false before the wizard writes its own routing config', () => {
    for (const p of ['INIT', 'BACKUP_CREATED', 'FRR_INSTALLED', 'TRANSIT_CONFIGURED'] as const) {
      expect(routingConfigIsLive(p)).toBe(false);
    }
  });
  it('is true from the neighbour step on', () => {
    for (const p of ['NEIGHBOR_UP', 'DUMMY_INTERFACES_CREATED', 'SERVICE_DUAL_STACK_ACTIVE', 'CUTOVER_COMPLETE'] as const) {
      expect(routingConfigIsLive(p)).toBe(true);
    }
  });
  it('gates both the route-filter save and the dummy advertise on it', () => {
    expect(src).toContain("if (activeOut === 'active' && routingConfigIsLive(state.phase)) {");
    expect(src).toContain('state.protocolConfig && routingConfigIsLive(state.phase)) {');
  });
});

import { waitForServiceAddresses } from '../frr-controller';

describe('waitForServiceAddresses (dummies step)', () => {
  const maps = [{ service: 'amf', ip: '10.0.71.5', dummyName: 'dummy-amf' }, { service: 'upf', ip: '10.0.71.7', dummyName: 'dummy-upf' }];
  const noSleep = (): Promise<void> => Promise.resolve();
  it('waits for networkd to assign the addresses after netplan apply returns', async () => {
    const outs = ['', '    inet 10.0.71.5/32 scope global dummy-amf', '    inet 10.0.71.5/32 x\n    inet 10.0.71.7/32 y'];
    let n = 0;
    const missing = await waitForServiceAddresses(maps, 15, () => Promise.resolve(outs[Math.min(n++, 2)]), noSleep);
    expect(missing).toEqual([]);
    expect(n).toBe(3);
  });
  it('reports what never appeared, and does not let 10.0.71.50 stand in for 10.0.71.5', async () => {
    const missing = await waitForServiceAddresses(maps, 3, () => Promise.resolve('    inet 10.0.71.50/32 z\n    inet 10.0.71.7/32 y'), noSleep);
    expect(missing.map(m => m.dummyName)).toEqual(['dummy-amf']);
  });
});
