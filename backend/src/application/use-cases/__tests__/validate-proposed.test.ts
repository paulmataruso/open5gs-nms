import { mergeForSave, mergeProposed } from '../validate-config';

// Validate must check what Apply would WRITE: the submitted document merged
// over the file on disk exactly as the repository's save does.
describe('mergeForSave (the save merge, for validation)', () => {
  it('merges maps, replaces arrays and scalars, and keeps keys the edit leaves out', () => {
    expect(mergeForSave({ a: 1, m: { x: 1, y: 2 }, l: [1, 2] }, { m: { y: 3 }, l: [9] }))
      .toEqual({ a: 1, m: { x: 1, y: 3 }, l: [9] });
  });
  it('deletes a key sent as null, at any depth', () => {
    expect(mergeForSave({ upf: { performance: { receive_batch: 8 }, gtpu: {} } }, { upf: { performance: null } }))
      .toEqual({ upf: { gtpu: {} } });
    expect(mergeForSave({ t: { a: { value: 1 }, b: { value: 2 } } }, { t: { b: null } })).toEqual({ t: { a: { value: 1 } } });
  });
});

describe('mergeProposed', () => {
  it('replaces each proposed service rawYaml with the merged result and leaves the rest', () => {
    const current = { upf: { pfcp: { addr: 'x' }, rawYaml: { upf: { a: 1 } } }, smf: { rawYaml: { smf: {} } } };
    const out = mergeProposed(current, { upf: { upf: { performance: { receive_batch: 0 } } } });
    expect(out.upf).toEqual({ pfcp: { addr: 'x' }, rawYaml: { upf: { a: 1, performance: { receive_batch: 0 } } } });
    expect(out.smf).toBe(current.smf);
  });
  it('ignores a service the host does not have', () => {
    expect(mergeProposed({}, { sepp2: { sepp: {} } })).toEqual({});
  });
});

import pino from 'pino';
import { ApplyConfigUseCase } from '../apply-config';
import { ValidateConfigUseCase } from '../validate-config';
import { IConfigRepository } from '../../../domain/interfaces/config-repository';
import { IHostExecutor } from '../../../domain/interfaces/host-executor';
import { IAuditLogger } from '../../../domain/interfaces/audit-logger';
import { IWebSocketBroadcaster } from '../../../domain/interfaces/websocket-broadcaster';
import { SyncPrometheusConfigUseCase } from '../sync-prometheus-config';
import { AllConfigsDto } from '../../dto';

describe('Apply refuses edits that ADD a validation error', () => {
  const upfCurrent = {
    nrf: { sbi: { addr: '127.0.0.10', port: 7777 }, rawYaml: {} },
    amf: { sbi: { addr: '127.0.0.5', port: 7777 }, ngap: { addr: '127.0.0.5' }, guami: [], tai: [], plmn_support: [], rawYaml: {} },
    smf: { sbi: { addr: '127.0.0.4', port: 7777 }, pfcp: { addr: '127.0.0.4' }, rawYaml: {} },
    upf: { pfcp: { addr: '127.0.0.7' }, gtpu: { addr: '127.0.0.7' }, rawYaml: { upf: {} } },
    ausf: { sbi: { addr: '127.0.0.11', port: 7777 }, rawYaml: {} },
    mme: { rawYaml: {} },
  };
  function setup(): { apply: ApplyConfigUseCase; backupAll: jest.Mock } {
    const backupAll = jest.fn().mockResolvedValue(undefined);
    const repo = { loadAll: jest.fn().mockResolvedValue(upfCurrent), backupAll } as unknown as IConfigRepository;
    const audit = { log: jest.fn().mockResolvedValue(undefined) } as unknown as IAuditLogger;
    const validate = new ValidateConfigUseCase(repo, pino({ level: 'silent' }));
    const apply = new ApplyConfigUseCase(repo, {} as IHostExecutor, audit, {} as IWebSocketBroadcaster, validate,
      pino({ level: 'silent' }), '/backups', {} as SyncPrometheusConfigUseCase,
      { execute: jest.fn() });
    return { apply, backupAll };
  }

  it('returns the errors and writes nothing (not even a backup)', async () => {
    const { apply, backupAll } = setup();
    const r = await apply.execute({ upf: { upf: { performance: { recieve_batch: 8 } } } } as unknown as AllConfigsDto);
    expect(r.success).toBe(false);
    expect(r.validationErrors.map(e => e.field)).toContain('upf.performance.recieve_batch');
    expect(backupAll).not.toHaveBeenCalled();
  });
});

describe('newErrorsFrom', () => {
  it('still applies when the validator itself throws', async () => {
    const backupAll = jest.fn().mockRejectedValue(new Error('reached the write step'));
    const repo = { loadAll: jest.fn().mockResolvedValue({}), backupAll } as unknown as IConfigRepository;
    const validate = new ValidateConfigUseCase(repo, pino({ level: 'silent' }));
    await expect(validate.newErrorsFrom({ upf: {} })).resolves.toEqual([]);
  });
});
