import {
  DecisionInput, MigrationJob, MAX_STAGING_ATTEMPTS,
  activeUnitsFromBaseline, decideNextStep, parseCoreStackSetting, parseDetect, parseJob,
} from '../easycore-auto-migrate';

const PINS = 'aaaa:bbbb:cccc:dddd';

function job(over: Partial<MigrationJob> = {}): MigrationJob {
  return {
    phase: 'staging', pinsKey: PINS, trigger: 'auto', startedAt: 't', updatedAt: 't',
    stagingAttempts: 1, backupDir: '/var/backups/open5gs-nms/easycore-auto-x', ...over,
  };
}

function input(over: Partial<DecisionInput> = {}): DecisionInput {
  return {
    setting: { kind: 'easycore' }, stack: 'legacy', corePresent: true, job: null,
    unitActive: false, phaseExit: null, cutoverStopped: false, pinsKey: PINS, force: false, ...over,
  };
}

describe('parseCoreStackSetting', () => {
  it('reads unset and easycore as easycore, legacy as the opt-out, anything else as invalid', () => {
    expect(parseCoreStackSetting(undefined)).toEqual({ kind: 'easycore' });
    expect(parseCoreStackSetting('')).toEqual({ kind: 'easycore' });
    expect(parseCoreStackSetting(' EasyCore ')).toEqual({ kind: 'easycore' });
    expect(parseCoreStackSetting('legacy')).toEqual({ kind: 'legacy' });
    expect(parseCoreStackSetting('LEGACY')).toEqual({ kind: 'legacy' });
    expect(parseCoreStackSetting('stock')).toEqual({ kind: 'invalid', value: 'stock' });
  });
});

describe('decideNextStep', () => {
  it('migrates a legacy host that has an Open5GS core', () => {
    expect(decideNextStep(input()).kind).toBe('stage');
  });

  it('does nothing at all with CORE_STACK=legacy, on any host and even when forced', () => {
    for (const stack of ['legacy', 'easycore'] as const) {
      const d = decideNextStep(input({ setting: { kind: 'legacy' }, stack, force: true }));
      expect(d.kind).toBe('none');
    }
    // Even mid-run: the opt-out wins over resolving a phase.
    expect(decideNextStep(input({ setting: { kind: 'legacy' }, job: job({ phase: 'staging' }), phaseExit: 0 })).kind).toBe('none');
  });

  it('refuses an unrecognised CORE_STACK instead of guessing', () => {
    expect(decideNextStep(input({ setting: { kind: 'invalid', value: 'stock' } })).kind).toBe('none');
  });

  it('only ever cleans up an EasyCore host, never stages or cuts over', () => {
    expect(decideNextStep(input({ stack: 'easycore' })).kind).toBe('cleanup');
    expect(decideNextStep(input({ stack: 'easycore', job: job({ phase: 'done' }) })).kind).toBe('cleanup');
    expect(decideNextStep(input({ stack: 'easycore', job: job({ phase: 'failed', failure: { phase: 'rollback', message: 'x', at: 't' } }) })).kind).toBe('cleanup');
  });

  it('is a no-op on a host with no Open5GS core', () => {
    const d = decideNextStep(input({ corePresent: false }));
    expect(d.kind).toBe('none');
    expect(d.kind === 'none' ? d.reason : '').toContain('no Open5GS core');
  });

  it('waits while the migration unit is running, whatever the job says', () => {
    expect(decideNextStep(input({ unitActive: true, job: job({ phase: 'cutover' }) })).kind).toBe('wait');
    expect(decideNextStep(input({ unitActive: true, stack: 'easycore' })).kind).toBe('wait');
  });

  describe('staging', () => {
    it('goes on to the cutover only when staging exited 0', () => {
      expect(decideNextStep(input({ job: job({ phase: 'staging' }), phaseExit: 0 })).kind).toBe('cutover');
    });
    it('never cuts over after a failed build: the host is left untouched', () => {
      const d = decideNextStep(input({ job: job({ phase: 'staging' }), phaseExit: 1 }));
      expect(d.kind).toBe('fail');
      if (d.kind === 'fail') expect(d.failure.phase).toBe('staging');
    });
    it('restarts an interrupted staging run, within the attempt budget', () => {
      expect(decideNextStep(input({ job: job({ phase: 'staging', stagingAttempts: 1 }), phaseExit: null })).kind).toBe('stage');
      expect(decideNextStep(input({ job: job({ phase: 'staging', stagingAttempts: MAX_STAGING_ATTEMPTS }), phaseExit: null })).kind).toBe('fail');
    });
    it('retries a failed build automatically only up to the budget, unless forced or the pins moved', () => {
      const failed = job({ phase: 'failed', stagingAttempts: MAX_STAGING_ATTEMPTS, failure: { phase: 'staging', message: 'x', at: 't' } });
      expect(decideNextStep(input({ job: failed })).kind).toBe('none');
      expect(decideNextStep(input({ job: { ...failed, stagingAttempts: 1 } })).kind).toBe('stage');
      expect(decideNextStep(input({ job: failed, force: true })).kind).toBe('stage');
      expect(decideNextStep(input({ job: failed, pinsKey: 'new:pins' })).kind).toBe('stage');
    });
  });

  describe('cutover', () => {
    it('deploys the IMS/VoWiFi configuration after a clean cutover', () => {
      expect(decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: 0, stack: 'easycore' })).kind).toBe('deploy');
    });
    it('records a refused cutover (nothing stopped) as a pre-flight failure', () => {
      const d = decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: 10 }));
      expect(d.kind === 'fail' && d.failure.phase).toBe('preflight');
    });
    it('records a cutover the script rolled back, and never retries it automatically', () => {
      const d = decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: 20 }));
      expect(d.kind).toBe('fail');
      if (d.kind !== 'fail') return;
      expect(d.failure).toMatchObject({ phase: 'cutover', rolledBack: true });
      const after = job({ phase: 'failed', failure: d.failure });
      expect(decideNextStep(input({ job: after })).kind).toBe('none');
      expect(decideNextStep(input({ job: after, force: true })).kind).toBe('stage');
      expect(decideNextStep(input({ job: after, pinsKey: 'new:pins' })).kind).toBe('stage');
    });
    it('reports a rollback that did not bring the core back', () => {
      const d = decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: 30 }));
      expect(d.kind === 'fail' && d.failure).toMatchObject({ phase: 'rollback', rolledBack: false });
    });
    it('rolls back a cutover interrupted after the stack was stopped', () => {
      const d = decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: null, cutoverStopped: true }));
      expect(d.kind).toBe('rollback');
    });
    it('does not roll back an interrupted cutover that never stopped anything', () => {
      const d = decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: null, cutoverStopped: false }));
      expect(d.kind === 'fail' && d.failure.phase).toBe('preflight');
    });
    it('treats an interrupted cutover whose stack.json says easycore as finished', () => {
      expect(decideNextStep(input({ job: job({ phase: 'cutover' }), phaseExit: null, stack: 'easycore', cutoverStopped: true })).kind).toBe('deploy');
    });
  });

  it('resumes a deploy interrupted by a backend restart', () => {
    expect(decideNextStep(input({ job: job({ phase: 'deploying' }), stack: 'easycore' })).kind).toBe('deploy');
  });

  it('resolves a rollback into rolled-back ok / not ok', () => {
    expect(decideNextStep(input({ job: job({ phase: 'rolling-back' }), phaseExit: 0 }))).toEqual({ kind: 'rolled-back', ok: true });
    expect(decideNextStep(input({ job: job({ phase: 'rolling-back' }), phaseExit: 30 }))).toEqual({ kind: 'rolled-back', ok: false });
    expect(decideNextStep(input({ job: job({ phase: 'rolling-back' }), phaseExit: null, stack: 'easycore' })).kind).toBe('rollback');
  });

  it('finishes a cleanup, and reports a failed one without failing the migration', () => {
    expect(decideNextStep(input({ stack: 'easycore', job: job({ phase: 'cleanup' }), phaseExit: 0 }))).toEqual({ kind: 'done', cleanup: { ok: true } });
    const d = decideNextStep(input({ stack: 'easycore', job: job({ phase: 'cleanup' }), phaseExit: 1 }));
    expect(d.kind === 'done' && d.cleanup.ok).toBe(false);
    expect(decideNextStep(input({ stack: 'easycore', job: job({ phase: 'cleanup' }), phaseExit: null })).kind).toBe('cleanup');
  });
});

describe('helpers', () => {
  it('activeUnitsFromBaseline reads only the units section, active ones, never frr', () => {
    const text = [
      '## nfs', 'open5gs-nrfd active',
      '## units', 'kamailio-pcscf active', 'kamailio-smsc inactive', 'pyhss-hss active', 'frr active',
      '## sctp', 's1ap 3',
    ].join('\n');
    expect(activeUnitsFromBaseline(text)).toEqual(['kamailio-pcscf', 'pyhss-hss']);
  });

  it('parseDetect reads auto-migrate.sh detect', () => {
    expect(parseDetect('stack=legacy\ncore=1\nkamailio=1\npyhss=0\nvowifi=1\n'))
      .toEqual({ stack: 'legacy', core: true, kamailio: true, pyhss: false, vowifi: true });
  });

  it('parseJob rejects anything malformed rather than inventing a phase', () => {
    expect(parseJob(null)).toBeNull();
    expect(parseJob('{')).toBeNull();
    expect(parseJob('{"phase":"staging"}')).toBeNull();
    expect(parseJob(JSON.stringify(job()))?.phase).toBe('staging');
  });
});
