import * as fs from 'fs';
import * as path from 'path';
import {
  restoreWizardZones,
  restoreWizardFreeDiameter,
  zoneNamesIn,
  WIZARD_ZONE_RE,
} from '../dns-migration-scoped-restore';

const EPC_PEERS = ['mme', 'hss', 'pcrf', 'smf'] as const;
const EPC_DOMAIN = 'epc.mnc001.mcc001.3gppnetwork.org';

/**
 * Mirrors DnsMigrationUseCase.applyPhase()'s own rewrite of a <svc>.conf.
 *
 * Deliberately a copy of the production regexes, because the property under
 * test is `restore(backup, apply(backup)) === backup` and nothing else can
 * produce a faithful "live" side. The agreement test at the bottom of this
 * file is what stops the copy drifting: it reads the real source and fails if
 * the apply path mutates a directive the restore does not own.
 */
function applyWizard(raw: string, identityNew: string, realmNew: string): string {
  let out = raw;
  out = out.replace(/^(Identity\s*=\s*)"[^"]+"/m, `$1"${identityNew}"`);
  out = out.replace(/^(Realm\s*=\s*)"[^"]+"/m, `$1"${realmNew}"`);
  out = out.replace(/^(\s*)(TLS_Cred\s*=.*;)/m, '$1#$2');
  out = out.replace(/^(\s*)(TLS_CA\s*=.*;)/m, '$1#$2');
  if (!/^\s*SecPort\s*=\s*0\s*;/m.test(out)) {
    out = out.replace(/^(Realm\s*=\s*"[^"]+"\s*;)/m, `$1\nSecPort = 0;`);
  }
  for (const peer of EPC_PEERS) {
    const re = new RegExp(`ConnectPeer\\s*=\\s*"${peer}\\.localdomain"\\s*\\{([^}]*)\\}`);
    out = out.replace(re, (_full, inner: string) => {
      const withoutConnectTo = inner.replace(/\s*ConnectTo\s*=\s*"[^"]+"\s*;/, '');
      return `ConnectPeer = "${peer}.${EPC_DOMAIN}" {${withoutConnectTo}}`;
    });
  }
  return out;
}

// Assembled from the documented freeDiameter directive shapes — never copied
// from a live host file, which carries real credentials.
const SMF_CONF_BEFORE = [
  'Identity = "smf.localdomain";',
  'Realm = "localdomain";',
  'Port = 3868;',
  'TLS_Cred = "/etc/freeDiameter/smf.cert.pem", "/etc/freeDiameter/smf.key.pem";',
  'TLS_CA = "/etc/freeDiameter/cacert.pem";',
  'LoadExtension = "dict_dcca.fdx";',
  '',
  'ConnectPeer = "pcrf.localdomain" { ConnectTo = "127.0.0.9"; No_TLS; };',
  '',
].join('\n');

describe('restoreWizardFreeDiameter', () => {
  it('reproduces the backup byte-for-byte when nothing else touched the file', () => {
    // The guarantee that matters: in the common case this must behave exactly
    // like the whole-file copy it replaces.
    const live = applyWizard(SMF_CONF_BEFORE, `smf.${EPC_DOMAIN}`, EPC_DOMAIN);
    expect(live).not.toBe(SMF_CONF_BEFORE);                  // the fixture really was migrated
    expect(live).toContain('SecPort = 0;');
    expect(live).toContain('#TLS_Cred');
    expect(restoreWizardFreeDiameter(SMF_CONF_BEFORE, live, EPC_PEERS)).toBe(SMF_CONF_BEFORE);
  });

  it("keeps OCS's Gy peer and VoWiFi's S6b peer, added after the backup", () => {
    // The bug: a whole-file copy deleted both. Losing the Gy line takes
    // prepaid charging down.
    const live =
      applyWizard(SMF_CONF_BEFORE, `smf.${EPC_DOMAIN}`, EPC_DOMAIN).trimEnd() + '\n' +
      `ConnectPeer = "ocs.${EPC_DOMAIN}" { ConnectTo = "127.0.1.10"; No_TLS; };\n` +
      `ConnectPeer = "aaa.${EPC_DOMAIN}" { ConnectTo = "127.0.0.16"; No_TLS; };\n`;

    const out = restoreWizardFreeDiameter(SMF_CONF_BEFORE, live, EPC_PEERS);

    expect(out).toContain(`ConnectPeer = "ocs.${EPC_DOMAIN}"`);
    expect(out).toContain(`ConnectPeer = "aaa.${EPC_DOMAIN}"`);
    // and the wizard's own entries are still rolled back
    expect(out).toContain('Identity = "smf.localdomain";');
    expect(out).toContain('ConnectPeer = "pcrf.localdomain"');
    expect(out).not.toContain('SecPort = 0;');
    expect(out).not.toContain('#TLS_Cred');
  });

  it('removes a directive the wizard inserted and the backup never had', () => {
    const live = 'Identity = "x.localdomain";\nRealm = "localdomain";\nSecPort = 0;\n';
    const backup = 'Identity = "x.localdomain";\nRealm = "localdomain";\n';
    expect(restoreWizardFreeDiameter(backup, live, EPC_PEERS)).toBe(backup);
  });

  it('restores an owned peer block that the live file has lost entirely', () => {
    const backup = 'Identity = "a.localdomain";\nConnectPeer = "hss.localdomain" { No_TLS; };\n';
    const live = 'Identity = "a.localdomain";\n';
    expect(restoreWizardFreeDiameter(backup, live, EPC_PEERS)).toContain('"hss.localdomain"');
  });

  it('leaves an unowned peer alone even when the backup lacks it', () => {
    const backup = 'Identity = "a.localdomain";\n';
    const live = 'Identity = "a.localdomain";\nConnectPeer = "ocs.x" { No_TLS; };\n';
    expect(restoreWizardFreeDiameter(backup, live, EPC_PEERS)).toContain('"ocs.x"');
  });

  it('is unchanged by a second application', () => {
    const live = applyWizard(SMF_CONF_BEFORE, `smf.${EPC_DOMAIN}`, EPC_DOMAIN);
    const once = restoreWizardFreeDiameter(SMF_CONF_BEFORE, live, EPC_PEERS);
    expect(restoreWizardFreeDiameter(SMF_CONF_BEFORE, once, EPC_PEERS)).toBe(once);
  });
});

// ── named.conf.local ─────────────────────────────────────────────────────────

const zoneBlock = (name: string): string =>
  `zone "${name}" {\n    type master;\n    file "/etc/bind/zones/${name}.zone";\n};\n`;

const NAMED_LOCAL_BEFORE = [
  '// managed by several modules',
  zoneBlock('ims.mnc001.mcc001.3gppnetwork.org'),
  zoneBlock('5gc.mnc070.mcc999.3gppnetwork.org'),
  '',
].join('\n');

describe('restoreWizardZones', () => {
  it('rolls back only the wizard zones, by name pattern', () => {
    const live =
      NAMED_LOCAL_BEFORE.replace(
        zoneBlock('5gc.mnc070.mcc999.3gppnetwork.org'),
        zoneBlock('5gc.mnc001.mcc001.3gppnetwork.org'),
      ) + '\n' + zoneBlock('epc.mnc001.mcc001.3gppnetwork.org');

    const out = restoreWizardZones(NAMED_LOCAL_BEFORE, live);
    const names = zoneNamesIn(out).sort();

    expect(names).toEqual(zoneNamesIn(NAMED_LOCAL_BEFORE).sort());
    expect(out).toContain(zoneBlock('5gc.mnc070.mcc999.3gppnetwork.org').trimEnd());
    expect(out).not.toContain('5gc.mnc001.mcc001');
    expect(out).not.toContain('epc.mnc001.mcc001');
  });

  it("keeps a zone another module added after the backup", () => {
    // The bug: a whole-file copy deleted it, and the owning module still
    // believed it was configured.
    const live = NAMED_LOCAL_BEFORE + '\n' + zoneBlock('epdg.mnc001.mcc001.3gppnetwork.org');
    const out = restoreWizardZones(NAMED_LOCAL_BEFORE, live);
    expect(out).toContain('epdg.mnc001.mcc001.3gppnetwork.org');
    expect(out).toContain('ims.mnc001.mcc001.3gppnetwork.org');
  });

  it('leaves a file with no wizard zones completely untouched', () => {
    const onlyForeign = zoneBlock('ims.mnc001.mcc001.3gppnetwork.org');
    expect(restoreWizardZones(onlyForeign, onlyForeign)).toBe(onlyForeign);
  });

  it('matches the wizard zone names and nothing adjacent', () => {
    expect(WIZARD_ZONE_RE.test('5gc.mnc001.mcc001.3gppnetwork.org')).toBe(true);
    expect(WIZARD_ZONE_RE.test('epc.mnc070.mcc999.3gppnetwork.org')).toBe(true);
    expect(WIZARD_ZONE_RE.test('ims.mnc001.mcc001.3gppnetwork.org')).toBe(false);
    expect(WIZARD_ZONE_RE.test('epdg.mnc001.mcc001.3gppnetwork.org')).toBe(false);
    expect(WIZARD_ZONE_RE.test('x.5gc.mnc001.mcc001.3gppnetwork.org')).toBe(false);
  });
});

// ── agreement with the real apply path ───────────────────────────────────────

describe('the restore owns everything the apply path mutates', () => {
  const SRC = fs.readFileSync(
    path.join(__dirname, '..', '..', '..', 'application', 'use-cases', 'dns-migration-usecase.ts'),
    'utf-8',
  );

  it('rolls back every single-line directive applyPhase rewrites or inserts', () => {
    // Scanned from the source rather than listed by hand: a NEW directive
    // added to the apply path and not to OWNED_DIRECTIVES would survive a
    // rollback, which is the one case a hardcoded list here could not catch.
    const mutated = new Set<string>();
    for (const m of SRC.matchAll(/raw = raw\.replace\(\/\^\(?\\?s?\*?\)?\(?\^?([A-Za-z_]+)/g)) {
      mutated.add(m[1]);
    }
    for (const m of SRC.matchAll(/\$1\\n([A-Za-z_]+)\s*=/g)) mutated.add(m[1]);
    // Guard against a regex that silently matched nothing.
    expect(mutated.size).toBeGreaterThanOrEqual(4);
    expect([...mutated].sort()).toEqual(
      expect.arrayContaining(['Identity', 'Realm', 'TLS_CA', 'TLS_Cred']),
    );

    const ownedSrc = fs.readFileSync(
      path.join(__dirname, '..', 'dns-migration-scoped-restore.ts'), 'utf-8',
    );
    const owned = /const OWNED_DIRECTIVES = \[([^\]]*)\]/.exec(ownedSrc)?.[1] ?? '';
    expect(owned).not.toBe('');
    for (const d of mutated) expect(owned).toContain(`'${d}'`);
  });

  it('uses the same peer list the apply path filters on', () => {
    expect(SRC).toContain("const EPC_CONF_SERVICES = ['mme', 'hss', 'pcrf', 'smf'] as const;");
    expect(SRC).toContain('restoreWizardFreeDiameter(backupRaw, liveRaw, EPC_CONF_SERVICES)');
  });

  it('no longer copies either shared file wholesale onto a live one', () => {
    // The defect itself: a whole-file copy of these two into place.
    expect(SRC).not.toMatch(/copyFile\(src, `\$\{FREEDIAMETER_DIR\}\/\$\{svc\}\.conf`\);\s*\n\s*details/);
    const copies = [...SRC.matchAll(/copyFile\(/g)].length;
    expect(copies).toBeGreaterThan(0);        // the fallbacks are still there
  });
});
