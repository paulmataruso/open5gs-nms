import * as fs from 'fs';
import * as path from 'path';

const ocs = { ocsIdentityDrift: jest.fn(), configureOcs: jest.fn() };
const ims = { isVoiceChargingEnabled: jest.fn(), setVoiceChargingEnabled: jest.fn() };
jest.mock('../../../../interfaces/rest/ocs-controller', () => ocs);
jest.mock('../../../../interfaces/rest/ims-controller', () => ims);

import { realignOcsAfterRealmChange } from '../ocs-realm-realign';

beforeEach(() => { jest.clearAllMocks(); });

describe('realignOcsAfterRealmChange', () => {
  it('re-configures OCS and re-points the S-CSCF Ro peer when SMF\'s realm moved', async () => {
    ocs.ocsIdentityDrift.mockReturnValue({ from: 'ocs.localdomain (localdomain)', to: 'ocs.epc.x (epc.x)' });
    ocs.configureOcs.mockResolvedValue({ success: true });
    ims.isVoiceChargingEnabled.mockReturnValue(true);
    const notes = await realignOcsAfterRealmChange();
    expect(ocs.configureOcs).toHaveBeenCalledWith({});
    expect(ims.setVoiceChargingEnabled).toHaveBeenCalledWith(true);
    expect(notes.join(' ')).toContain('ocs.epc.x');
  });
  it('does nothing when OCS already matches (or is not set up)', async () => {
    ocs.ocsIdentityDrift.mockReturnValue(null);
    expect(await realignOcsAfterRealmChange()).toEqual([]);
    expect(ocs.configureOcs).not.toHaveBeenCalled();
  });
  it('leaves voice charging alone when it is off, and reports a failed Configure without throwing', async () => {
    ocs.ocsIdentityDrift.mockReturnValue({ from: 'a', to: 'b' });
    ocs.configureOcs.mockResolvedValue({ success: false, error: 'boom' });
    const notes = await realignOcsAfterRealmChange();
    expect(notes.join(' ')).toContain('FAILED');
    expect(ims.setVoiceChargingEnabled).not.toHaveBeenCalled();
  });
});

describe('wiring', () => {
  const root = path.join(__dirname, '../../../..');
  it('index.ts hands the realign hook to the DNS migration use-case', () => {
    const src = fs.readFileSync(path.join(root, 'index.ts'), 'utf-8');
    expect(src).toMatch(/new DnsMigrationUseCase\([^)]*realignOcsAfterRealmChange,?\s*\)/);
  });
  it('Phase B and rollback both run the hook after smf.conf\'s realm changes', () => {
    const src = fs.readFileSync(path.join(root, 'application/use-cases/dns-migration-usecase.ts'), 'utf-8');
    const body = (decl: string): string => {
      const start = src.indexOf(decl);
      expect(start).toBeGreaterThan(-1);
      const next = src.indexOf('\n  async ', start + decl.length);
      return src.slice(start, next === -1 ? undefined : next);
    };
    expect(body('async applyPhaseB(')).toContain('await this.afterDiameterRealmChange()');
    expect(body('async rollbackMigration(')).toContain('await this.afterDiameterRealmChange()');
  });
});
