import { preservableZoneLines, upsertZoneRecordLine, zoneARecordLine, upsertImsHssHostsLine } from '../bind-zone-records';

/**
 * The epc.mnc<mnc>.mcc<mcc>.3gppnetwork.org zone file is shared. The DNS/FQDN
 * Migration Wizard regenerates it wholesale from its own fixed core-17-NF
 * list -- which has no notion of optional add-on modules -- while three
 * modules each merge one record of their own into it: VoWiFi's `aaa`, SecGW's
 * `secgw` and IMS's `ocs`.
 *
 * A merge, never a rewrite, is what lets those three lines survive each
 * other's Configure runs. All three modules carried their own copy of this
 * function and none of them was tested; ims-controller.ts's own comment
 * described the copy chain, so the duplication was known.
 *
 * The coexistence assertions are the point: most of these would still pass
 * against a function that rewrote the file, and those that check the other
 * two modules' records are still present would not.
 */

/** This deployment's real zone file, read from the live host. */
const LIVE = `$TTL 300
$ORIGIN epc.mnc001.mcc001.3gppnetwork.org.

@   IN SOA   ns1 hostmaster (1785697304 3600 1800 604800 300)
@   IN NS    ns1
ns1 IN A     127.0.0.8

hss IN A 127.0.0.8
mme IN A 127.0.0.2
smf IN A 127.0.0.4
pcrf IN A 127.0.0.9
aaa IN A 127.0.0.11
secgw IN A 10.0.1.195
ocs IN A 127.0.1.10
`;

const recordsIn = (raw: string): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const m of raw.matchAll(/^(\S+)\s+IN\s+A\s+(\S+)\s*$/gm)) out[m[1]] = m[2];
  return out;
};

describe('the record line this project writes', () => {
  it('is name IN A ip', () => {
    expect(zoneARecordLine('aaa', '127.0.0.11')).toBe('aaa IN A 127.0.0.11');
  });
});

describe('three modules sharing one zone file', () => {
  it('replaces only its own record', () => {
    const out = upsertZoneRecordLine(LIVE, 'aaa', '10.20.30.40');
    const recs = recordsIn(out);
    expect(recs.aaa).toBe('10.20.30.40');
    // The other two modules' records are untouched -- the whole point.
    expect(recs.secgw).toBe('10.0.1.195');
    expect(recs.ocs).toBe('127.0.1.10');
    // And so are the core-17 records the migration wizard owns.
    expect(recs.hss).toBe('127.0.0.8');
    expect(recs.mme).toBe('127.0.0.2');
    expect(recs.smf).toBe('127.0.0.4');
    expect(recs.pcrf).toBe('127.0.0.9');
  });

  it('each module\'s upsert leaves the other two intact, in any order', () => {
    let out = LIVE;
    for (const [name, ip] of [['aaa', '10.0.0.1'], ['ocs', '10.0.0.2'], ['secgw', '10.0.0.3']]) {
      out = upsertZoneRecordLine(out, name, ip);
    }
    const recs = recordsIn(out);
    expect(recs.aaa).toBe('10.0.0.1');
    expect(recs.ocs).toBe('10.0.0.2');
    expect(recs.secgw).toBe('10.0.0.3');
    expect(Object.keys(recs).sort())
      .toEqual(['aaa', 'hss', 'mme', 'ns1', 'ocs', 'pcrf', 'secgw', 'smf']);
  });

  it('appends a record that is not there yet', () => {
    const withoutOcs = LIVE.replace('ocs IN A 127.0.1.10\n', '');
    const out = upsertZoneRecordLine(withoutOcs, 'ocs', '127.0.1.10');
    expect(recordsIn(out).ocs).toBe('127.0.1.10');
    // Appending must not disturb what was already there.
    expect(recordsIn(out).secgw).toBe('10.0.1.195');
  });

  it('is idempotent — a repeat Configure changes nothing', () => {
    // Every module calls this on each Configure, and IMS specifically skips
    // its write (and the rndc reload) when the result is unchanged.
    const out = upsertZoneRecordLine(LIVE, 'aaa', '127.0.0.11');
    expect(out).toBe(LIVE);
  });

  it('never leaves two A records for one name', () => {
    // Two A records means round-robin, so half the lookups would return the
    // stale address -- a silent, intermittent failure.
    let out = LIVE;
    for (const ip of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) {
      out = upsertZoneRecordLine(out, 'aaa', ip);
    }
    expect((out.match(/^aaa\s+IN\s+A\s+/gm) ?? []).length).toBe(1);
    expect(recordsIn(out).aaa).toBe('10.0.0.3');
  });
});

describe('formatting the real file actually uses', () => {
  it('matches a column-aligned record written by the generator', () => {
    // The wizard's own header records are padded (`ns1 IN A     127.0.0.8`),
    // so the pattern has to tolerate runs of whitespace, not one space.
    const out = upsertZoneRecordLine(LIVE, 'ns1', '127.0.0.99');
    expect(recordsIn(out).ns1).toBe('127.0.0.99');
    expect((out.match(/^ns1\s+IN\s+A\s+/gm) ?? []).length).toBe(1);
  });

  it('keeps the $TTL/$ORIGIN header and the SOA intact', () => {
    const out = upsertZoneRecordLine(LIVE, 'aaa', '10.0.0.1');
    expect(out).toContain('$TTL 300');
    expect(out).toContain('$ORIGIN epc.mnc001.mcc001.3gppnetwork.org.');
    expect(out).toContain('@   IN SOA   ns1 hostmaster (1785697304 3600 1800 604800 300)');
    expect(out).toContain('@   IN NS    ns1');
  });

  it('ends with exactly one newline after an append', () => {
    // A zone file whose last record lacks a trailing newline is a parse error
    // in some BIND versions, and a doubled one accumulates across Configures.
    const out = upsertZoneRecordLine(LIVE.trimEnd(), 'brand-new', '10.0.0.9');
    expect(out.endsWith('\n')).toBe(true);
    expect(out.endsWith('\n\n')).toBe(false);
  });

  it('does not match a record whose name merely ends with the same text', () => {
    // 'cs' must not match 'ocs'. Anchoring is what prevents one module's
    // upsert from rewriting another's record.
    const out = upsertZoneRecordLine(LIVE, 'cs', '10.9.9.9');
    expect(recordsIn(out).ocs).toBe('127.0.1.10');
    expect(recordsIn(out).cs).toBe('10.9.9.9');
  });

  it('treats the record name literally, not as a pattern', () => {
    // The name is interpolated into a RegExp, so it is escaped. No writer here
    // passes a name with metacharacters today; this keeps it safe if one does.
    const raw = 'axc IN A 1.1.1.1\n';
    const out = upsertZoneRecordLine(raw, 'a.c', '2.2.2.2');
    expect(out).toContain('axc IN A 1.1.1.1');
    expect(out).toContain('a.c IN A 2.2.2.2');
  });
});

describe('a documented boundary', () => {
  it('does not recognise a class-less A record, and appends instead', () => {
    // `aaa A 1.2.3.4` is valid zone syntax that this pattern does not match,
    // so the upsert appends a SECOND A record rather than replacing it -- and
    // two A records round-robin. No writer here emits that form, which is why
    // this is recorded rather than handled. If a future writer starts
    // emitting class-less records, this test is where that shows up.
    const raw = 'aaa A 1.2.3.4\n';
    const out = upsertZoneRecordLine(raw, 'aaa', '5.6.7.8');
    expect(out).toContain('aaa A 1.2.3.4');
    expect(out).toContain('aaa IN A 5.6.7.8');
  });
});

describe('carrying records across a wholesale zone regeneration', () => {
  // The DNS/FQDN Migration Wizard rebuilds the epc zone from its own fixed
  // core-NF list. These are the names it owns in that zone.
  const OWNED = ['hss', 'mme', 'smf', 'pcrf'];

  it('keeps the three add-on modules\' records', () => {
    // The whole point. Phase A is labelled "DNS only. Zero risk." in the UI,
    // and it used to delete all three. Losing `ocs` breaks S-CSCF Ro charging
    // outright, because cdp resolves its <Peer FQDN> with a synchronous
    // getaddrinfo().
    const kept = preservableZoneLines(LIVE, OWNED);
    expect(kept).toContain('aaa IN A 127.0.0.11');
    expect(kept).toContain('secgw IN A 10.0.1.195');
    expect(kept).toContain('ocs IN A 127.0.1.10');
  });

  it('drops the A records the generator re-emits, so nothing duplicates', () => {
    const kept = preservableZoneLines(LIVE, OWNED).join('\n');
    for (const name of OWNED) {
      expect(kept).not.toMatch(new RegExp(`^${name}\\s+IN\\s+A`, 'm'));
    }
    // ns1's A record comes back from the SOA block, so it must not be kept
    // either -- a carried copy plus the regenerated one is a duplicate A
    // record, which round-robins.
    expect(kept).not.toMatch(/^ns1\s+IN\s+A/m);
  });

  it('drops the SOA and NS lines, which are regenerated', () => {
    const kept = preservableZoneLines(LIVE, OWNED).join('\n');
    expect(kept).not.toContain('IN SOA');
    expect(kept).not.toContain('IN NS');
  });

  it('drops the $TTL/$ORIGIN header and comments', () => {
    const kept = preservableZoneLines(
      '$TTL 300\n$ORIGIN x.\n$INCLUDE other\n; a comment\n\nkeep IN A 1.2.3.4\n',
      [],
    );
    expect(kept).toEqual(['keep IN A 1.2.3.4']);
  });

  it('keeps a record type the generator does not emit, even on a name it owns', () => {
    // The precise rule: the generator owns each name's A RECORD, not the name.
    // An operator's TXT on `mme` conflicts with nothing it writes, and
    // dropping it was silent data loss in a file operators edit.
    const kept = preservableZoneLines('mme IN A 1.1.1.1\nmme IN TXT "maintenance window"\n', OWNED);
    expect(kept).toEqual(['mme IN TXT "maintenance window"']);
  });

  it('keeps a multi-label, underscored owner name — the old pattern could not', () => {
    // `_sip._udp` is an ordinary SRV owner name. The previous character class
    // excluded dots, so a record like this could not match at all and was
    // dropped on every re-run.
    const kept = preservableZoneLines('_sip._udp IN SRV 10 10 5060 pcscf\n', OWNED);
    expect(kept).toEqual(['_sip._udp IN SRV 10 10 5060 pcscf']);
  });

  it('keeps the 3GPP service-discovery types and the common ones', () => {
    const zone = [
      'x IN AAAA 2001:db8::1',
      'y IN CNAME hss',
      'z IN NAPTR 10 50 "s" "x-3gpp-amf:x-n2" "" _n2._sctp',
      'w IN MX 10 mail',
      'v IN CAA 0 issue "letsencrypt.org"',
    ].join('\n');
    expect(preservableZoneLines(zone, OWNED)).toHaveLength(5);
  });

  it('treats owner names case-insensitively, as DNS does', () => {
    // MME and mme are the same name; keeping an `MME IN A` beside the
    // regenerated `mme IN A` would be a duplicate the resolver round-robins.
    expect(preservableZoneLines('MME IN A 9.9.9.9\n', OWNED)).toEqual([]);
  });

  it('keeps a class-less record, which the upsert path does not recognise', () => {
    // `aaa A 1.2.3.4` omits the IN class. It is valid zone syntax and is
    // preserved here; note upsertZoneRecordLine above deliberately does NOT
    // match that form, which is recorded as a boundary in its own test.
    expect(preservableZoneLines('other A 1.2.3.4\n', OWNED)).toEqual(['other A 1.2.3.4']);
    // ...but a class-less A on an OWNED name is still the generator's to
    // re-emit, so it must not be carried forward as a duplicate.
    expect(preservableZoneLines('mme A 1.2.3.4\n', OWNED)).toEqual([]);
  });

  it('ignores a line that is not a record at all', () => {
    expect(preservableZoneLines('this is not a record\nnot-a-type QQQ 1\n', OWNED)).toEqual([]);
  });

  it('returns nothing for an empty or absent zone', () => {
    expect(preservableZoneLines('', OWNED)).toEqual([]);
  });

  it('carries only the first line of a parenthesised multi-line record', () => {
    // A documented boundary, not a behaviour to rely on. Only the SOA is
    // conventionally wrapped this way and `@` is already excluded, so no
    // writer in this project produces one. If that changes, this test is
    // where it surfaces.
    const kept = preservableZoneLines('rec IN TXT ( "part one"\n  "part two" )\n', OWNED);
    expect(kept).toEqual(['rec IN TXT ( "part one"']);
  });
});

describe('what happens at the zone apex', () => {
  const OWNED = ['hss', 'mme', 'smf', 'pcrf'];

  it('drops the apex NS, which is regenerated', () => {
    expect(preservableZoneLines('@   IN NS    ns1\n', OWNED)).toEqual([]);
  });

  it('keeps a NON-apex NS, which is a real delegation', () => {
    // A child-zone delegation is not this zone's own authority record and
    // the generator never emits one, so deleting it would break the child.
    expect(preservableZoneLines('sub IN NS ns.elsewhere.\n', OWNED))
      .toEqual(['sub IN NS ns.elsewhere.']);
  });

  it('keeps an apex record the generator does not emit', () => {
    expect(preservableZoneLines('@ IN TXT "owned by the NMS"\n', OWNED))
      .toEqual(['@ IN TXT "owned by the NMS"']);
  });

  it('still drops the apex SOA, including its wrapped form', () => {
    const soa = '@   IN SOA   ns1 hostmaster (1785697304 3600 1800 604800 300)\n';
    expect(preservableZoneLines(soa, OWNED)).toEqual([]);
  });
});

describe('upsertImsHssHostsLine', () => {
  const OLD = 'hss.ims.mnc070.mcc999.3gppnetwork.org';
  const NEW = 'hss.ims.mnc001.mcc001.3gppnetwork.org';
  const BASE = '127.0.0.1 localhost\n::1 localhost ip6-localhost\n';

  it('replaces the previous domain\'s line in place after an IMS domain change, instead of appending', () => {
    // Observed on a fresh host after a PLMN migration: both lines present.
    const before = `${BASE}127.0.1.3  ${OLD}\n10.0.0.5 other\n`;
    const after = upsertImsHssHostsLine(before, '127.0.1.3', NEW);
    expect(after).toBe(`${BASE}127.0.1.3  ${NEW}\n10.0.0.5 other\n`);
    expect(after).not.toContain(OLD);
  });

  it('collapses duplicates an earlier append left behind into one line', () => {
    const before = `${BASE}127.0.1.3  ${OLD}\n127.0.1.3  ${NEW}\n`;
    const after = upsertImsHssHostsLine(before, '127.0.1.3', NEW);
    expect(after.match(/hss\.ims\./g)).toHaveLength(1);
    expect(after).toContain(`127.0.1.3  ${NEW}`);
  });

  it('appends on first configure and is idempotent after', () => {
    const first = upsertImsHssHostsLine(BASE, '127.0.1.3', NEW);
    expect(first).toBe(`${BASE}127.0.1.3  ${NEW}\n`);
    expect(upsertImsHssHostsLine(first, '127.0.1.3', NEW)).toBe(first);
  });

  it('keeps lines it did not write: another address, or extra aliases', () => {
    const before = `${BASE}10.9.9.9  ${OLD}\n127.0.1.3  ${OLD} hss\n`;
    const after = upsertImsHssHostsLine(before, '127.0.1.3', NEW);
    expect(after).toContain(`10.9.9.9  ${OLD}`);
    expect(after).toContain(`127.0.1.3  ${OLD} hss`);
    expect(after).toContain(`127.0.1.3  ${NEW}\n`);
  });
});
