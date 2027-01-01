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
    const { notes, failures } = await realignOcsAfterRealmChange();
    expect(ocs.configureOcs).toHaveBeenCalledWith({});
    expect(ims.setVoiceChargingEnabled).toHaveBeenCalledWith(true);
    expect(notes.join(' ')).toContain('ocs.epc.x');
    expect(failures).toEqual([]);
  });
  it('does nothing when OCS already matches (or is not set up)', async () => {
    ocs.ocsIdentityDrift.mockReturnValue(null);
    expect(await realignOcsAfterRealmChange()).toEqual({ notes: [], failures: [] });
    expect(ocs.configureOcs).not.toHaveBeenCalled();
  });
  it('leaves voice charging alone when it is off, and reports a failed Configure without throwing', async () => {
    ocs.ocsIdentityDrift.mockReturnValue({ from: 'a', to: 'b' });
    ocs.configureOcs.mockResolvedValue({ success: false, error: 'boom' });
    const { notes, failures } = await realignOcsAfterRealmChange();
    expect(notes.join(' ')).toContain('FAILED');
    // A failure must be reported AS a failure, so the caller's phase fails —
    // not only as a note in an otherwise-successful log.
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('boom');
    expect(ims.setVoiceChargingEnabled).not.toHaveBeenCalled();
  });
  it('reports a thrown error as a failure too', async () => {
    ocs.ocsIdentityDrift.mockImplementation(() => { throw new Error('state unreadable'); });
    const { failures } = await realignOcsAfterRealmChange();
    expect(failures.join(' ')).toContain('state unreadable');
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
