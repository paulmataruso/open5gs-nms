import pino from 'pino';
import { LoadConfigUseCase } from '../load-config';
import { OPEN5GS_DAEMON_SERVICES, IConfigRepository } from '../../../domain/interfaces/config-repository';
import { IAuditLogger } from '../../../domain/interfaces/audit-logger';

// Each loader returns a document naming its own NF, so a mix-up is visible.
function fakeRepo(): IConfigRepository {
  const repo: Record<string, unknown> = {};
  for (const nf of OPEN5GS_DAEMON_SERVICES) {
    const method = `load${nf.charAt(0).toUpperCase()}${nf.slice(1)}`;
    repo[method] = jest.fn(() => Promise.resolve({ rawYaml: { nf } }));
  }
  return repo as unknown as IConfigRepository;
}

describe('LoadConfigUseCase.executeForService', () => {
  const audit = { log: jest.fn() } as unknown as IAuditLogger;
  const uc = new LoadConfigUseCase(fakeRepo(), audit, pino({ level: 'silent' }));

  it.each([...OPEN5GS_DAEMON_SERVICES])('returns the %s document', async (nf) => {
    // Only nrf/amf/smf/upf/ausf used to be handled; the other twelve resolved
    // undefined and GET /api/config/<nf> answered { success: true } with no data.
    await expect(uc.executeForService(nf)).resolves.toEqual({ nf });
  });
});
