import pino from 'pino';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DnsMigrationUseCase, DnsMigrationPlan, supersededZonesAfter } from '../dns-migration-usecase';
import type { IHostExecutor, CommandResult } from '../../../domain/interfaces/host-executor';
import type { IConfigRepository } from '../../../domain/interfaces/config-repository';
import type { IAuditLogger } from '../../../domain/interfaces/audit-logger';

/**
 * Phase A must keep the superseded PLMN's zones serving; they go only once
 * nothing references them.
 *
 * Found live on a PLMN migration 999/70 -> 001/01: Phase A deleted
 * 5gc./epc.mnc070.mcc999 straight away, while every NF still used the old
 * FQDNs until Phase B (Diameter) and Phase C (SBI) rewrote and restarted it.
 * In that window UDR logged `Could not resolve host:
 * scp.5gc.mnc070.mcc999.3gppnetwork.org` then `ogs_sbi_parse_uri() failed`.
 */
const OLD_SGC = '5gc.mnc070.mcc999.3gppnetwork.org';
const OLD_EPC = 'epc.mnc070.mcc999.3gppnetwork.org';
const NEW_SGC = '5gc.mnc001.mcc001.3gppnetwork.org';
const NEW_EPC = 'epc.mnc001.mcc001.3gppnetwork.org';
const ZONES = '/proc/1/root/etc/bind/zones';
const NAMED = '/proc/1/root/etc/bind/named.conf.local';
const STATE = '/etc/open5gs/backups/dns-migration/state.json';

const stanza = (z: string): string => `zone "${z}" {\n    type master;\n    file "/etc/bind/zones/${z}.zone";\n};\n`;

function memHost(files: Map<string, string>): IHostExecutor {
  const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', exitCode: 0 });
  const host: Partial<IHostExecutor> = {
    readFile: (p: string): Promise<string> => files.has(p) ? Promise.resolve(files.get(p) as string) : Promise.reject(new Error(`ENOENT ${p}`)),
    writeFile: (p: string, c: string): Promise<void> => { files.set(p, c); return Promise.resolve(); },
    fileExists: (p: string): Promise<boolean> => Promise.resolve(files.has(p) || [...files.keys()].some(k => k.startsWith(`${p}/`))),
    copyFile: (a: string, b: string): Promise<void> => {
      if (!files.has(a)) return Promise.reject(new Error(`ENOENT ${a}`));
      files.set(b, files.get(a) as string);
      return Promise.resolve();
    },
    createDirectory: (): Promise<void> => Promise.resolve(),
    listDirectory: (d: string): Promise<string[]> => Promise.resolve(
      [...files.keys()].filter(k => k.startsWith(`${d}/`)).map(k => k.slice(d.length + 1)).filter(n => !n.includes('/'))),
    restartService: (): Promise<CommandResult> => Promise.resolve(ok()),
    executeCommand: (cmd: string): Promise<CommandResult> =>
      Promise.resolve(ok(cmd === 'dig' ? '127.0.0.10' : '')),
    executeLocalCommand: (cmd: string, args: string[]): Promise<CommandResult> => {
      if (cmd === 'rm') for (const a of args.filter(x => !x.startsWith('-'))) files.delete(a);
      return Promise.resolve(ok());
    },
  };
  return host as IHostExecutor;
}

function setup(): { files: Map<string, string>; uc: DnsMigrationUseCase; repo: { restoreBackup: jest.Mock; backupAll: jest.Mock } } {
  const files = new Map<string, string>([
    [`${ZONES}/${OLD_SGC}.zone`, 'scp IN A 127.0.0.200\n'],
    [`${ZONES}/${OLD_EPC}.zone`, 'hss IN A 127.0.0.8\naaa IN A 127.0.1.20\n'],
    [NAMED, `${stanza(OLD_SGC)}\n${stanza(OLD_EPC)}`],
    [STATE, JSON.stringify({ sgcDomain: OLD_SGC, epcDomain: OLD_EPC, peerIps: {} })],
    ['/proc/1/root/etc/resolv.conf', 'nameserver 127.0.0.1\n'],
  ]);
  const repo = { restoreBackup: jest.fn().mockResolvedValue(undefined), backupAll: jest.fn().mockResolvedValue(undefined) };
  const uc = new DnsMigrationUseCase(
    memHost(files), repo as unknown as IConfigRepository,
    { log: jest.fn().mockResolvedValue(undefined) } as unknown as IAuditLogger, pino({ level: 'silent' }),
  );
  return { files, uc, repo };
}

const PLAN = {
  mcc: '001', mnc: '01', sgcDomain: NEW_SGC, epcDomain: NEW_EPC,
  dnsEntries: [
    { fqdn: `scp.${NEW_SGC}`, ip: '127.0.0.10', zone: '5gc' },
    { fqdn: `hss.${NEW_EPC}`, ip: '127.0.0.10', zone: 'epc' },
  ],
  freeDiameterChanges: [], sbiChanges: [], advertiseChanges: [], warnings: [],
} as unknown as DnsMigrationPlan;

describe('superseded zones', () => {
  it('Phase A writes the new zones ALONGSIDE the old ones — nothing loses resolution mid-migration', async () => {
    const { files, uc } = setup();
    const r = await uc.applyPhaseA(PLAN);
    expect(r.success).toBe(true);
    for (const z of [OLD_SGC, OLD_EPC, NEW_SGC, NEW_EPC]) {
      expect(files.has(`${ZONES}/${z}.zone`)).toBe(true);
      expect(files.get(NAMED)).toContain(`zone "${z}"`);
    }
    expect(await uc.pendingSupersededZones()).toEqual([OLD_SGC, OLD_EPC].sort());
  });

  it('removeSupersededZones (end of Phase C / PLMN Phase D) deletes them, and a re-run is a no-op', async () => {
    const { files, uc } = setup();
    await uc.applyPhaseA(PLAN);
    const notes = await uc.removeSupersededZones();
    expect(notes).toHaveLength(2);
    for (const z of [OLD_SGC, OLD_EPC]) {
      expect(files.has(`${ZONES}/${z}.zone`)).toBe(false);
      expect(files.get(NAMED)).not.toContain(`zone "${z}"`);
    }
    for (const z of [NEW_SGC, NEW_EPC]) expect(files.get(NAMED)).toContain(`zone "${z}"`);
    expect(await uc.pendingSupersededZones()).toEqual([]);
    const before = files.get(NAMED);
    expect(await uc.removeSupersededZones()).toEqual([]);
    expect(files.get(NAMED)).toBe(before);
  });

  it('a Phase A re-run keeps the pending list instead of losing it', async () => {
    const { uc } = setup();
    await uc.applyPhaseA(PLAN);
    await uc.applyPhaseA(PLAN);
    expect(await uc.pendingSupersededZones()).toEqual([OLD_SGC, OLD_EPC].sort());
  });

  it('rollback after the zones were removed restores their files from the backup', async () => {
    const { files, uc } = setup();
    const backup = await uc.createMigrationBackup();
    await uc.applyPhaseA(PLAN);
    await uc.removeSupersededZones();
    expect(files.has(`${ZONES}/${OLD_EPC}.zone`)).toBe(false);
    const r = await uc.rollbackMigration(backup.backupId);
    expect(r.success).toBe(true);
    expect(files.get(`${ZONES}/${OLD_EPC}.zone`)).toBe('hss IN A 127.0.0.8\naaa IN A 127.0.1.20\n');
    expect(files.has(`${ZONES}/${OLD_SGC}.zone`)).toBe(true);
    expect(files.get(NAMED)).toContain(`zone "${OLD_EPC}"`);
  });
});

describe('supersededZonesAfter', () => {
  it('never lists a zone the plan serves — migrating back must not delete the live zone', () => {
    const prior = { sgcDomain: NEW_SGC, epcDomain: NEW_EPC, supersededZones: [OLD_SGC, OLD_EPC] };
    expect(supersededZonesAfter(prior, { sgcDomain: OLD_SGC, epcDomain: OLD_EPC })).toEqual([NEW_SGC, NEW_EPC].sort());
  });
  it('is empty on a first run and when the domains did not change', () => {
    expect(supersededZonesAfter(null, { sgcDomain: NEW_SGC, epcDomain: NEW_EPC })).toEqual([]);
    expect(supersededZonesAfter({ sgcDomain: NEW_SGC, epcDomain: NEW_EPC }, { sgcDomain: NEW_SGC, epcDomain: NEW_EPC })).toEqual([]);
  });
});

describe('wiring: who removes the superseded zones', () => {
  const dnsSrc = readFileSync(join(__dirname, '..', 'dns-migration-usecase.ts'), 'utf-8');
  const plmnSrc = readFileSync(join(__dirname, '..', 'plmn-migration-usecase.ts'), 'utf-8');
  const body = (src: string, decl: string): string => {
    const start = src.indexOf(decl);
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf('\n  async ', start + decl.length);
    return src.slice(start, next === -1 ? undefined : next);
  };
  it('the DNS wizard removes them at the end of Phase C, unless told to defer', () => {
    expect(body(dnsSrc, 'async applyPhaseC(')).toContain('if (!opts.deferZoneCleanup) details.push(...await this.removeSupersededZones())');
    expect(body(dnsSrc, 'async applyPhaseA(')).not.toContain('removeNamedZone(');
  });
  it('the PLMN wizard defers past its Phase C and removes them in Phase D', () => {
    expect(body(plmnSrc, 'async applyPhaseC(')).toContain('applyPhaseC(dnsPlan, { deferZoneCleanup: true })');
    expect(body(plmnSrc, 'async applyPhaseD(')).toContain('await this.dnsMigrationUseCase.removeSupersededZones()');
  });
});
