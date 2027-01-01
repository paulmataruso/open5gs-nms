import pino from 'pino';
import { Db } from 'mongodb';
import { ISubscriberRepository } from '../../domain/interfaces/subscriber-repository';
import { IAuditLogger } from '../../domain/interfaces/audit-logger';
import { IConfigRepository } from '../../domain/interfaces/config-repository';
import { subscriberSchema, imsiSchema } from '../../domain/services/validation-schemas';
import { SubscriberDto } from '../dto';
import { Subscriber, SubscriberListItem } from '../../domain/entities/subscriber';
import { TunManagementUseCase } from './tun-management';
import { ipv4CidrOverlaps } from '../../domain/services/ip-utils';
import { resolveDnnDevPairs, findSmfPoolsWiderThanUpf } from '../../domain/services/dnn-dev-resolver';
import { withImsDefaultPccRules } from '../../domain/services/ims-pcc-defaults';

/** One static host route the NMS manages for a Framed-Routing session. */
interface StaticRoute {
  dnn: string;
  cidr: string;
}

/**
 * Just the slice fields the Framed-Routing helpers below read.
 *
 * Structural rather than `SubscriberSlice[]` so both the entity's slice list
 * and the DTO's satisfy it without a cast at the four call sites (they differ
 * only in an optional `_id`). Every field is optional because these helpers run
 * against request input as well as stored documents.
 */
interface SubscriberSliceLike {
  session?: Array<{
    name?: string;
    framed_routes_static?: boolean;
    ipv4_framed_routes?: string[];
    ipv6_framed_routes?: string[];
  }>;
}

export class SubscriberManagementUseCase {
  constructor(
    private readonly subscriberRepo: ISubscriberRepository,
    private readonly auditLogger: IAuditLogger,
    private readonly logger: pino.Logger,
    private readonly tunUseCase: TunManagementUseCase,
    private readonly configRepo: IConfigRepository,
    private readonly db: Db,
  ) {}

  // ── Framed Routing: static host route management ───────────────────────────

  /**
   * Static framed routes to install, keyed so a dnn+cidr pair is comparable
   * between the old and new slice lists.
   *
   * The VALUE carries dnn and cidr as separate fields rather than making the
   * caller parse them back out of the key. Real bug, fixed 2026-11-26: the key
   * is `${dnn}::${cidr}` and the caller recovered the cidr with
   * `key.split('::')[1]`, but `::` is IPv6 zero-compression -- so
   * `internet::2001:db8::/64` split to `2001:db8`, and EVERY IPv6 static
   * framed route was handed to `ip route add/del` as a truncated prefix.
   * It failed into a catch that only logs a warning, so the route silently
   * never appeared. IPv4 was unaffected, which is why it survived.
   */
  private collectStaticRoutes(
    slices: SubscriberSliceLike[] | undefined,
  ): Map<string, StaticRoute> {
    const map = new Map<string, StaticRoute>();
    for (const sl of slices ?? []) {
      for (const sess of sl.session ?? []) {
        if (!sess.framed_routes_static) continue;
        const dnn = sess.name;
        if (!dnn) continue;
        for (const cidr of [...(sess.ipv4_framed_routes ?? []), ...(sess.ipv6_framed_routes ?? [])]) {
          map.set(`${dnn}::${cidr}`, { dnn, cidr });
        }
      }
    }
    return map;
  }

  // Join logic lives in dnn-dev-resolver.ts (shared with tun-management.ts's #29
  // fix) — see that file's comment for the dnn/subnet/CIDR-overlap fallback chain.
  private async resolveDnnDevMap(): Promise<Map<string, string>> {
    const [smf, upf] = await Promise.all([this.configRepo.loadSmf(), this.configRepo.loadUpf()]);
    const smfSessions = smf.session ?? [];
    const upfSessions = upf.session ?? [];

    const pairs = resolveDnnDevPairs(smfSessions, upfSessions, (dnn, subnet) => {
      this.logger.warn(
        { dnn, subnet },
        'No matching UPF session found for SMF DNN (by dnn or subnet) — static routes for this DNN will fall back to the default device',
      );
    });

    // The join above tolerates SMF/UPF prefix-length differences by design, so it
    // cannot report the one direction that is an outage: an SMF pool wider than the
    // UPF pool carrying it means the SMF can allocate an address ogstun has no route
    // for, and that UE attaches with full signal and no data path.
    for (const m of findSmfPoolsWiderThanUpf(smfSessions, upfSessions)) {
      this.logger.warn(
        {
          dnn: m.dnn, dev: m.dev, smfSubnet: m.smfSubnet,
          upfSubnet: m.upfSubnet, unroutableAddresses: m.unroutableAddresses,
        },
        `SMF pool for DNN '${m.dnn}' (${m.smfSubnet}) is wider than the UPF pool on `
        + `${m.dev} (${m.upfSubnet}) — ${m.unroutableAddresses} allocatable addresses `
        + 'have no data path; a UE given one attaches with signal but no internet',
      );
    }

    return new Map(pairs.map((p) => [p.dnn, p.dev]));
  }

  // Diffs old vs new session state and adds/removes static host routes for the delta.
  // `newSlices === undefined` means this update didn't touch sessions at all — skip.
  private async syncStaticRoutes(
    oldSlices: SubscriberSliceLike[] | undefined,
    newSlices: SubscriberSliceLike[] | undefined,
  ): Promise<void> {
    if (newSlices === undefined) return;
    const oldMap = this.collectStaticRoutes(oldSlices);
    const newMap = this.collectStaticRoutes(newSlices);

    const toAdd: StaticRoute[] = [];
    const toRemove: StaticRoute[] = [];
    for (const [key, route] of newMap) {
      if (!oldMap.has(key)) toAdd.push(route);
    }
    for (const [key, route] of oldMap) {
      if (!newMap.has(key)) toRemove.push(route);
    }
    if (toAdd.length === 0 && toRemove.length === 0) return;

    const dnnDevMap = await this.resolveDnnDevMap();
    for (const { cidr, dnn } of toRemove) {
      const dev = dnnDevMap.get(dnn) ?? 'ogstun';
      try {
        await this.tunUseCase.removeRoute(cidr, dev);
      } catch (err) {
        this.logger.warn({ cidr, dev, err: String(err) }, 'Failed to remove static framed route');
      }
    }
    for (const { cidr, dnn } of toAdd) {
      const dev = dnnDevMap.get(dnn) ?? 'ogstun';
      try {
        await this.tunUseCase.addRoute(cidr, dev);
      } catch (err) {
        this.logger.warn({ cidr, dev, err: String(err) }, 'Failed to add static framed route');
      }
    }
  }

  // update() doesn't run the full subscriberSchema (dto is a Partial<SubscriberDto>
  // missing required top-level fields like imsi/security, which would fail a full
  // parse) — so the schema's max(8)-per-family framed-route cap never applies here.
  // Enforced directly instead, since a 9th route isn't rejected by Open5GS, it's
  // silently dropped (OGS_MAX_NUM_OF_FRAMED_ROUTES_IN_PDN).
  private validateFramedRouteLimits(slices: SubscriberSliceLike[] | undefined): void {
    for (const sl of slices ?? []) {
      for (const sess of sl.session ?? []) {
        const dnn = sess.name ?? '(unnamed)';
        const v4 = sess.ipv4_framed_routes?.length ?? 0;
        const v6 = sess.ipv6_framed_routes?.length ?? 0;
        if (v4 > 8) throw new Error(`Session '${dnn}': Open5GS supports a maximum of 8 IPv4 framed routes per session (got ${v4})`);
        if (v6 > 8) throw new Error(`Session '${dnn}': Open5GS supports a maximum of 8 IPv6 framed routes per session (got ${v6})`);
      }
    }
  }

  // ── Framed Routing: non-blocking overlap/duplicate warnings ────────────────

  private async computeFramedRouteWarnings(imsi: string, slices: SubscriberSliceLike[]): Promise<string[]> {
    const warnings: string[] = [];
    const newRoutes: Array<{ dnn: string; cidr: string; family: 'v4' | 'v6' }> = [];
    for (const sl of slices ?? []) {
      for (const sess of sl.session ?? []) {
        const dnn = sess.name ?? '(unnamed)';
        for (const cidr of sess.ipv4_framed_routes ?? []) newRoutes.push({ dnn, cidr, family: 'v4' });
        for (const cidr of sess.ipv6_framed_routes ?? []) newRoutes.push({ dnn, cidr, family: 'v6' });
      }
    }
    if (newRoutes.length === 0) return warnings;

    const others = await this.subscriberRepo.getAllFramedRoutes(imsi);
    for (const r of newRoutes) {
      for (const other of others) {
        const otherList = r.family === 'v4' ? other.ipv4 : other.ipv6;
        for (const otherCidr of otherList) {
          // IPv4: full numeric-range overlap check. IPv6: exact-string duplicate only
          // (no 128-bit prefix math here — no IPv6 CIDR library in this codebase and
          // full range math is disproportionate for a warn-only check).
          const conflict = r.family === 'v4' ? ipv4CidrOverlaps(r.cidr, otherCidr) : r.cidr === otherCidr;
          if (conflict) {
            warnings.push(
              `${r.cidr} (${r.dnn}) overlaps ${other.imsi}${other.nickname ? ` (${other.nickname})` : ''}'s framed route ${otherCidr} on '${other.apn}'`,
            );
          }
        }
      }
    }

    try {
      const [smf, upf] = await Promise.all([this.configRepo.loadSmf(), this.configRepo.loadUpf()]);
      const poolSubnets: string[] = [
        ...(((smf as any).session ?? []) as any[]).map((s) => s.subnet).filter(Boolean),
        ...(((upf as any).session ?? []) as any[]).map((s) => s.subnet).filter(Boolean),
      ];
      for (const r of newRoutes.filter((x) => x.family === 'v4')) {
        for (const pool of poolSubnets) {
          if (ipv4CidrOverlaps(r.cidr, pool)) {
            warnings.push(`${r.cidr} (${r.dnn}) overlaps the core UE pool subnet ${pool}`);
          }
        }
      }
    } catch (err) {
      this.logger.warn({ err: String(err) }, 'Could not check framed routes against UPF/SMF pool subnets');
    }

    return warnings;
  }

  async list(
    skip: number = 0,
    limit: number = 50,
    sortOrder: 'asc' | 'desc' = 'asc',
    sortBy: 'imsi' | 'ue_ipv4' | 'apn' = 'imsi',
  ): Promise<{ subscribers: SubscriberListItem[]; total: number }> {
    const [subscribers, total] = await Promise.all([
      this.subscriberRepo.findAll(skip, limit, sortOrder, sortBy),
      this.subscriberRepo.count(),
    ]);
    return { subscribers, total };
  }

  async search(query: string, skip: number = 0, limit: number = 50): Promise<{
    subscribers: SubscriberListItem[];
    total: number;
  }> {
    const [subscribers, total] = await Promise.all([
      this.subscriberRepo.search(query, skip, limit),
      this.subscriberRepo.searchCount(query),
    ]);
    return { subscribers, total };
  }

  async getByImsi(imsi: string): Promise<Subscriber | null> {
    return this.subscriberRepo.findByImsi(imsi);
  }

  async getFramedRoutes() {
    return this.subscriberRepo.getAllFramedRoutes();
  }

  async create(dto: SubscriberDto): Promise<{ warnings: string[] }> {
    const parsed = subscriberSchema.safeParse(dto);
    if (!parsed.success) {
      const errors = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
      throw new Error(`Validation failed: ${errors.join(', ')}`);
    }

    const existing = await this.subscriberRepo.findByImsi(dto.imsi);
    if (existing) {
      throw new Error(`Subscriber with IMSI ${dto.imsi} already exists`);
    }

    const subscriber: Subscriber = {
      ...dto,
      // An ims session sent without PCC rules gets the QCI 1/2 voice and
      // video rules the Subscribers page pre-fills, so an API-created
      // subscriber can set up a VoLTE bearer too.
      slice: withImsDefaultPccRules(dto.slice ?? []),
      schema_version: 1,
      __v: 0,
    };

    await this.subscriberRepo.create(subscriber);
    await this.syncStaticRoutes(undefined, subscriber.slice);
    const warnings = await this.computeFramedRouteWarnings(dto.imsi, subscriber.slice);

    this.logger.info({ imsi: dto.imsi }, 'Subscriber created');
    await this.auditLogger.log({
      action: 'subscriber_create',
      user: 'admin',
      target: dto.imsi,
      success: true,
    });
    return { warnings };
  }

  async update(imsi: string, dto: Partial<SubscriberDto>): Promise<{ warnings: string[] }> {
    const existing = await this.subscriberRepo.findByImsi(imsi);
    if (!existing) {
      throw new Error(`Subscriber with IMSI ${imsi} not found`);
    }

    const renamingImsi = !!dto.imsi && dto.imsi !== imsi;
    if (renamingImsi) {
      const parsed = imsiSchema.safeParse(dto.imsi);
      if (!parsed.success) {
        throw new Error(parsed.error.errors[0]?.message ?? 'Invalid IMSI');
      }
      const conflict = await this.subscriberRepo.findByImsi(dto.imsi!);
      if (conflict) {
        throw new Error(`Subscriber with IMSI ${dto.imsi} already exists`);
      }
    }

    if (dto.slice) {
      this.validateFramedRouteLimits(dto.slice);
      // Only an ims session NEW to its slice is filled in; an existing one
      // with no rules was left that way on purpose.
      dto = { ...dto, slice: withImsDefaultPccRules(dto.slice, existing.slice) };
    }

    await this.subscriberRepo.update(imsi, dto);
    await this.syncStaticRoutes(existing.slice, dto.slice);
    const warnings = dto.slice ? await this.computeFramedRouteWarnings(imsi, dto.slice) : [];

    if (renamingImsi) {
      const newImsi = dto.imsi!;
      // Subscriber groups reference members by raw IMSI value, not a foreign
      // key — without this cascade, a renamed subscriber silently falls out
      // of every group it belonged to.
      await this.db.collection('nms_subscriber_groups').updateMany(
        { imsis: imsi },
        { $set: { 'imsis.$[elem]': newImsi } },
        { arrayFilters: [{ elem: imsi }] },
      );
      // IMS (PyHSS) and SMS (OsmoHLR) each keep their own IMSI-keyed copy of
      // the subscriber and reconcile by treating any IMSI missing from the
      // current Mongo set as deleted — a rename here looks to them like
      // "old IMSI deleted, new IMSI created" until their own sync-subscribers
      // endpoint runs again, so surface that explicitly rather than leaving
      // a silently stale external record.
      warnings.push(
        `IMSI changed from ${imsi} to ${newImsi} — re-sync IMS/SMS subscribers if those modules are configured, otherwise their external systems will still reference the old IMSI.`,
      );
    }

    this.logger.info({ imsi, renamedTo: renamingImsi ? dto.imsi : undefined }, 'Subscriber updated');
    await this.auditLogger.log({
      action: 'subscriber_update',
      user: 'admin',
      target: renamingImsi ? `${imsi} -> ${dto.imsi}` : imsi,
      success: true,
    });
    return { warnings };
  }

  async autoAssignMsisdn(
    startingNumber: string,
    overwrite: boolean,
    user: string,
    imsis?: string[],
  ): Promise<{ assigned: number; skipped: number }> {
    if (!/^\d+$/.test(startingNumber)) throw new Error('Starting number must be numeric digits only.');
    const allSubs = await this.subscriberRepo.findAllFull();
    const scopedSet = imsis?.length ? new Set(imsis) : null;
    const scopedSubs = scopedSet ? allSubs.filter(s => scopedSet.has(s.imsi)) : allSubs;

    // Gap-fill: a bare incrementing counter that only skips subscribers who
    // already have SOME number collides head-on with existing assignments once
    // it reaches subscribers without one — e.g. if the first 5 and last 5 of 20
    // subscribers already hold sequential MSISDNs from a prior run, a counter
    // starting fresh at startingNumber would hand the middle 10 numbers already
    // held by the first 5. Build the set of every MSISDN already held by ANY
    // subscriber (not just those in scope) and skip occupied numbers while
    // marching the counter, so gaps between existing blocks are correctly
    // filled instead of collided with. A subscriber's own number is excluded
    // from "occupied" only when it's in scope AND about to be overwritten.
    const occupied = new Set<string>();
    for (const s of allSubs) {
      const willBeReassigned = overwrite && (scopedSet ? scopedSet.has(s.imsi) : true);
      if (willBeReassigned) continue;
      for (const m of s.msisdn ?? []) occupied.add(m);
    }

    let counter = BigInt(startingNumber);
    let assigned = 0;
    let skipped = 0;
    for (const sub of scopedSubs) {
      if (!overwrite && sub.msisdn && sub.msisdn.length > 0) {
        skipped++;
        continue;
      }
      while (occupied.has(counter.toString())) counter++;
      const newNumber = counter.toString();
      occupied.add(newNumber);
      await this.subscriberRepo.update(sub.imsi, { msisdn: [newNumber] });
      counter++;
      assigned++;
    }
    this.logger.info({ assigned, skipped, startingNumber, scope: imsis?.length ? `selected(${imsis.length})` : 'all' }, 'MSISDN auto-assign complete');
    await this.auditLogger.log({
      action: 'subscriber_msisdn_assign',
      user,
      details: `assigned=${assigned} skipped=${skipped} start=${startingNumber} overwrite=${overwrite} scope=${imsis?.length ? `selected(${imsis.length})` : 'all'}`,
      success: true,
    });
    return { assigned, skipped };
  }

  async delete(imsi: string): Promise<void> {
    const existing = await this.subscriberRepo.findByImsi(imsi);
    if (!existing) {
      throw new Error(`Subscriber with IMSI ${imsi} not found`);
    }

    await this.subscriberRepo.delete(imsi);
    await this.syncStaticRoutes(existing.slice, []);

    // Both collections reference members by raw IMSI value, not a foreign
    // key (same reason the rename path above cascades to
    // nms_subscriber_groups) — without this, a deleted subscriber leaves an
    // orphaned IMSI behind: a phantom member in any group's imsis[], or a
    // ghost entry in a charging plan's imsis[] that (a) permanently blocks
    // deleting that plan, since the delete endpoint refuses while
    // imsis.length > 0, and (b) can't be cleared through the normal
    // reassign-to-another-plan flow either, since that resolves identities
    // against real subscriber records and a deleted IMSI no longer
    // resolves to one. Confirmed live via the API regression suite's
    // charging-plans module.
    await this.db.collection('nms_subscriber_groups').updateMany(
      { imsis: imsi },
      { $pull: { imsis: imsi } as any },
    );
    await this.db.collection('nms_charging_plans').updateMany(
      { imsis: imsi },
      { $pull: { imsis: imsi } as any },
    );

    // OCS (if installed) keeps its own service+product+bucket records
    // keyed by these same identities, entirely independent of Mongo — the
    // two $pull calls above only clean up this project's own bookkeeping.
    // Lazy import: subscriber-management.ts is an application-layer
    // use-case, charging-plans-controller.ts is the interfaces/rest layer
    // that owns the real OCS RPC logic — same "don't statically import the
    // REST layer from a use-case, or a sibling module back" shape as the
    // pstn-controller.ts/asterisk-2g-controller.ts convention. Best-effort:
    // never let OCS being unreachable block a subscriber delete.
    try {
      const { removeSubscriberFromOcs } = await import('../../interfaces/rest/charging-plans-controller');
      const msisdns = Array.isArray((existing as any).msisdn) ? (existing as any).msisdn : [];
      await removeSubscriberFromOcs([imsi, ...msisdns]);
    } catch (err) {
      this.logger.warn({ imsi, err: String(err) }, 'Subscriber delete: OCS cleanup failed (non-fatal)');
    }

    this.logger.info({ imsi }, 'Subscriber deleted');
    await this.auditLogger.log({
      action: 'subscriber_delete',
      user: 'admin',
      target: imsi,
      success: true,
    });
  }

  async bulkAddApn(
    requestedSessions: Array<Record<string, unknown> & { name?: string; pcc_rule?: unknown[] }>,
    overwrite: boolean,
    sst: number,
    sd: string | undefined,
    user: string,
    imsis?: string[],
  ): Promise<{ updated: number; skipped: number; errors: string[]; skippedReasons: string[] }> {
    // The requested sessions are new to every subscriber they land on, so an
    // ims session among them gets the default PCC rules when it has none.
    const sessions = withImsDefaultPccRules([{ session: requestedSessions }])[0].session ?? requestedSessions;
    const allSubs = await this.subscriberRepo.findAllFull();
    const scopedSubs = imsis?.length ? allSubs.filter(s => imsis.includes(s.imsi)) : allSubs;
    let updated = 0;
    let skipped = 0;
    const errors: string[] = [];
    // SST/SD are a request for that slice to exist, not just a filter — if no
    // slice on a subscriber matches, one is created with the given SST/SD
    // and the requested session(s) rather than silently skipping. Skipping
    // now only happens when a matching slice exists but every requested
    // session is already present and "Overwrite" is off.
    const skippedReasons: string[] = [];

    for (const sub of scopedSubs) {
      try {
        const slices: any[] = (sub as any).slice ?? [];

        // Find the target slice by SST and optionally SD
        const targetIdx = slices.findIndex((sl: any) => {
          if (sl.sst !== sst) return false;
          if (sd !== undefined && sd !== '' && sl.sd !== sd) return false;
          return true;
        });

        let newSlices: any[];

        if (targetIdx < 0) {
          // No matching slice — create one.
          const newSlice: any = { sst, session: [...sessions] };
          if (sd !== undefined && sd !== '') newSlice.sd = sd;
          if (slices.length === 0) newSlice.default_indicator = true;
          newSlices = [...slices, newSlice];
        } else {
          const targetSlice = slices[targetIdx];
          const existingSessions: any[] = targetSlice.session ?? [];
          let updatedSessions = [...existingSessions];
          let changed = false;

          for (const sess of sessions) {
            const existingIdx = existingSessions.findIndex(
              (s: any) => s.name === sess.name,
            );
            if (existingIdx >= 0) {
              if (!overwrite) continue;
              updatedSessions[existingIdx] = sess;
              changed = true;
            } else {
              updatedSessions = [...updatedSessions, sess];
              changed = true;
            }
          }

          if (!changed) {
            skipped++;
            skippedReasons.push(`${sub.imsi}: session(s) already present and "Overwrite" is off`);
            continue;
          }

          newSlices = slices.map((sl: any, i: number) =>
            i === targetIdx ? { ...sl, session: updatedSessions } : sl,
          );
        }

        await this.subscriberRepo.update(sub.imsi, { slice: newSlices } as any);
        updated++;
      } catch (err) {
        errors.push(`${sub.imsi}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.logger.info({ updated, skipped, errors: errors.length, scope: imsis?.length ? `selected(${imsis.length})` : 'all' }, 'Bulk APN add complete');
    await this.auditLogger.log({
      action: 'subscriber_bulk_add_apn',
      user,
      target: `${sessions.map((s: any) => s.name).join(',')} — ${updated} subscribers (scope=${imsis?.length ? `selected(${imsis.length})` : 'all'})`,
      success: true,
    });

    return { updated, skipped, errors, skippedReasons };
  }
}
