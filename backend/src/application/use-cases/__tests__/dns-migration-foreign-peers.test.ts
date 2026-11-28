import pino from 'pino';
import { DnsMigrationUseCase } from '../dns-migration-usecase';
import type { IHostExecutor } from '../../../domain/interfaces/host-executor';
import type { IConfigRepository } from '../../../domain/interfaces/config-repository';
import type { IAuditLogger } from '../../../domain/interfaces/audit-logger';

/**
 * `smf.conf` holds THREE independently-owned ConnectPeer lines: Gx (the core
 * SMF's own), S6b (VoWiFi's `aaa.*`) and Gy (OCS's `ocs.*`) -- CLAUDE.md
 * architectural pattern #17. The DNS/FQDN Migration Wizard rewrites peer
 * identities in that file to their new FQDNs, and it must rewrite only the
 * core ones.
 *
 * One line does that:
 *
 *     if (!(EPC_CONF_SERVICES as readonly string[]).includes(peerName)) continue;
 *
 * Nothing tested it. Without it, VoWiFi's `aaa.epc.mnc001.mcc001...` peer gets
 * its identity rewritten as though it were a core NF, which breaks S6b -- and
 * OCS's `ocs.*` likewise breaks Gy charging. Both are silent: the migration
 * reports success, and the damage shows up as a Diameter peer that will not
 * come up.
 *
 * computeMigrationPlan() is the right place to assert this. It is the dry-run
 * phase, writes nothing at all, and the plan it returns is exactly the set of
 * changes Phase C would apply.
 */

const EPC = 'epc.mnc001.mcc001.3gppnetwork.org';

/** A peer block in the form freeDiameter actually uses. */
const peer = (identity: string, ip: string): string =>
  `ConnectPeer = "${identity}" { ConnectTo = "${ip}"; No_TLS; };`;

/**
 * An smf.conf carrying all three owners, as a real deployment has it.
 * Deliberately NOT taken from the live host: a real freeDiameter conf can
 * contain credentials, so this is assembled from the shapes alone.
 */
const SMF_CONF = [
  'Identity = "smf.localdomain";',
  'Realm = "localdomain";',
  peer('pcrf.localdomain', '127.0.0.9'),   // core, Gx — must be rewritten
  peer('aaa.localdomain', '127.0.0.11'),   // VoWiFi, S6b — must be left alone
  peer('ocs.localdomain', '127.0.1.10'),   // OCS, Gy — must be left alone
].join('\n');

const NF_YAML = (addr: string): string =>
  `sbi:\n  server:\n    - address: ${addr}\n      port: 7777\n`;

function makeUseCase(confs: Record<string, string>): DnsMigrationUseCase {
  const host: Partial<IHostExecutor> = {
    readFile: (p: string): Promise<string> => {
      for (const [svc, body] of Object.entries(confs)) {
        if (p.endsWith(`/${svc}.conf`)) return Promise.resolve(body);
      }
      // mme.yaml supplies the PLMN; anything else is "absent".
      if (p.endsWith('mme.yaml')) {
        return Promise.resolve('mme:\n  gummei:\n    - plmn_id:\n        mcc: 001\n        mnc: 01\n');
      }
      return Promise.reject(new Error(`absent: ${p}`));
    },
    fileExists: (): Promise<boolean> => Promise.resolve(false),
  };
  const repo: Partial<IConfigRepository> = {
    getRawYaml: (): Promise<string> => Promise.resolve(NF_YAML('127.0.0.1')),
  };
  const audit: Partial<IAuditLogger> = { log: (): Promise<void> => Promise.resolve() };
  return new DnsMigrationUseCase(
    host as IHostExecutor,
    repo as IConfigRepository,
    audit as IAuditLogger,
    pino({ level: 'silent' }),
  );
}

describe('migrating freeDiameter peer identities', () => {
  it('rewrites the core Gx peer', async () => {
    const plan = await makeUseCase({ smf: SMF_CONF }).computeMigrationPlan();
    const smf = plan.freeDiameterChanges.find((c) => c.file === 'smf.conf');
    expect(smf).toBeDefined();
    const names = smf!.peers.map((p) => p.peer);
    expect(names).toContain('pcrf');
  });

  it('leaves VoWiFi\'s S6b peer and OCS\'s Gy peer completely alone', async () => {
    // The assertion that matters. These two lines belong to other modules and
    // the wizard has no business touching them.
    const plan = await makeUseCase({ smf: SMF_CONF }).computeMigrationPlan();
    const smf = plan.freeDiameterChanges.find((c) => c.file === 'smf.conf');
    const names = smf!.peers.map((p) => p.peer);
    expect(names).not.toContain('aaa');
    expect(names).not.toContain('ocs');
  });

  it('does not plan a DNS record for another module\'s peer', async () => {
    // A foreign peer leaking into the peer list would also add an A record for
    // it to the epc zone, which the owning module already manages itself.
    const plan = await makeUseCase({ smf: SMF_CONF }).computeMigrationPlan();
    const fqdns = plan.dnsEntries.map((e) => e.fqdn);
    expect(fqdns).not.toContain(`aaa.${EPC}`);
    expect(fqdns).not.toContain(`ocs.${EPC}`);
  });

  it('still migrates every core peer when a foreign peer sits between them', async () => {
    // Ordering guard: the foreign peers are in the middle of the file above, so
    // a `break` in place of `continue` would silently stop at the first one and
    // skip whatever followed.
    const reordered = [
      'Identity = "smf.localdomain";',
      'Realm = "localdomain";',
      peer('aaa.localdomain', '127.0.0.11'),
      peer('pcrf.localdomain', '127.0.0.9'),
      peer('hss.localdomain', '127.0.0.8'),
    ].join('\n');
    const plan = await makeUseCase({ smf: reordered }).computeMigrationPlan();
    const smf = plan.freeDiameterChanges.find((c) => c.file === 'smf.conf');
    const names = smf!.peers.map((p) => p.peer);
    expect(names).toContain('pcrf');
    expect(names).toContain('hss');
    expect(names).not.toContain('aaa');
  });
});
