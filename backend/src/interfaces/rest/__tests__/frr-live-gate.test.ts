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
