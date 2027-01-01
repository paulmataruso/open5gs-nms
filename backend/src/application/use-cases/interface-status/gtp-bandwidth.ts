/**
 * GTP-U (N3) User-Plane Bandwidth Monitor
 *
 * Tracks live Up/Down throughput for UE traffic only — deliberately excludes
 * signaling (S1AP/NGAP/PFCP/Diameter). Rather than filtering by port on a
 * shared physical NIC, this reads the byte counters of the UPF's own
 * per-DNN tun devices (upf.yaml's session[].dev, e.g. ogstun/ogstun2) — those
 * interfaces carry nothing but decapsulated UE payload by construction, so a
 * plain interface-level rate is already exactly "GTP U-Plane traffic" with
 * zero risk of double-counting signaling that happens to share a physical NIC.
 *
 * From a TUN device's perspective: userspace (open5gs-upfd) writes decapsulated
 * uplink UE packets into the tun for kernel routing (counted as RX by the
 * kernel), and reads kernel-routed downlink reply packets back out to
 * re-encapsulate toward the UE (counted as TX). So RX bytes/sec = uplink
 * (UE upload), TX bytes/sec = downlink (UE download).
 *
 * Runs a lightweight background sampler (not per-request) so the REST
 * endpoint is always an instant, non-blocking read of the last computed rate.
 */

import pino from 'pino';
import { IHostExecutor } from '../../../domain/interfaces/host-executor';
import { IConfigRepository } from '../../../domain/interfaces/config-repository';

export interface DnnBandwidth {
  dnn: string;
  dev: string;
  upMbps: number;
  downMbps: number;
}

export interface GtpBandwidth {
  upMbps: number;
  downMbps: number;
  perDnn: DnnBandwidth[];
  sampledAt: number;
}

const SAMPLE_INTERVAL_MS = 2000;

/** Open5GS's tun device for a session entry that names none (lib/pfcp, `ogstun`). */
const DEFAULT_UPF_DEV = 'ogstun';

/**
 * The tun device behind each DNN in upf.yaml's `session` list, one entry per
 * device.
 *
 * An entry with no `dev` is served by Open5GS's default device, ogstun -- and
 * stock upf.yaml's 10.45.0.0/16 catch-all is exactly such an entry. Skipping
 * dev-less entries (the old behaviour) left the main data DNN out of live
 * throughput and Traffic History on every stock host, so a real download
 * showed as 0 Mbps while only the small ims device was counted. A dev-less
 * entry with no dnn is reported as `internet`, the name UE Validation uses for
 * the same pool. The IPv4 and IPv6 halves of one DNN share a device and are
 * counted once.
 */
export function upfDnnDevices(sessions: unknown): Array<{ dnn: string; dev: string }> {
  const list = Array.isArray(sessions) ? sessions as Array<{ dnn?: unknown; dev?: unknown }> : [];
  const out: Array<{ dnn: string; dev: string }> = [];
  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const dev = typeof s.dev === 'string' && s.dev ? s.dev : DEFAULT_UPF_DEV;
    if (out.some(o => o.dev === dev)) continue;
    const dnn = typeof s.dnn === 'string' && s.dnn ? s.dnn : (dev === DEFAULT_UPF_DEV ? 'internet' : dev);
    out.push({ dnn, dev });
  }
  return out;
}

export class GtpBandwidthMonitor {
  private timer: NodeJS.Timeout | null = null;
  private lastSample: { ts: number; counters: Record<string, { rx: number; tx: number }> } | null = null;
  private latest: GtpBandwidth = { upMbps: 0, downMbps: 0, perDnn: [], sampledAt: 0 };

  constructor(
    private readonly hostExecutor: IHostExecutor,
    private readonly configRepo: IConfigRepository,
    private readonly logger: pino.Logger,
  ) {}

  start(): void {
    if (this.timer) return;
    this.sample().catch(err => this.logger.warn({ err: String(err) }, 'GTP bandwidth: initial sample failed'));
    this.timer = setInterval(() => {
      this.sample().catch(err => this.logger.warn({ err: String(err) }, 'GTP bandwidth: sample failed'));
    }, SAMPLE_INTERVAL_MS);
  }

  getLatest(): GtpBandwidth {
    return this.latest;
  }

  /** Public: reused by the Prometheus traffic-history exporter for device discovery. */
  async getDnnDevices(): Promise<Array<{ dnn: string; dev: string }>> {
    const upf = await this.configRepo.loadUpf();
    return upfDnnDevices((upf as { rawYaml?: { upf?: { session?: unknown } } }).rawYaml?.upf?.session);
  }

  /**
   * Public, stateless: current cumulative rx/tx byte counters per DNN tun
   * device, independent of this monitor's own 2s rate-sampling loop. Used by
   * the Prometheus exporter, which wants the raw absolute counter at scrape
   * time (Prometheus computes rates itself via `rate()`/`increase()`).
   */
  async getRawCounters(): Promise<Array<{ dnn: string; dev: string; rxBytes: number; txBytes: number }>> {
    const devices = await this.getDnnDevices();
    const results: Array<{ dnn: string; dev: string; rxBytes: number; txBytes: number }> = [];
    for (const { dnn, dev } of devices) {
      const c = await this.readCounter(dev);
      if (c) results.push({ dnn, dev, rxBytes: c.rx, txBytes: c.tx });
    }
    return results;
  }

  /**
   * Public, stateless, same reasoning as getRawCounters() above — packet
   * (not byte) counts per DNN tun device. Added 2026-09-26: the Open5GS
   * core dashboard's own "UPF N3 Packet Rate" panel read
   * fivegs_ep_n3_gtp_{in,out}datapktn3upf directly — confirmed live those
   * are real, currently-scraped series that never leave 0, the same
   * disabled-upstream-code-path issue (open5gs/open5gs#3100) already
   * documented and worked around for the neighboring byte-throughput panel
   * (which reads THIS class's own rx/tx byte counters instead of Open5GS's
   * own equally-dead datavolumeqosleveln3upf). Same tun device, same
   * `/sys/class/net/.../statistics/` mechanism, just the packet-count files
   * instead of the byte-count ones — a real, always-populated kernel
   * counter on any network interface, confirmed live to hold real nonzero
   * values on this deployment's own ogstun device.
   */
  async getRawPacketCounters(): Promise<Array<{ dnn: string; dev: string; rxPackets: number; txPackets: number }>> {
    const devices = await this.getDnnDevices();
    const results: Array<{ dnn: string; dev: string; rxPackets: number; txPackets: number }> = [];
    for (const { dnn, dev } of devices) {
      const c = await this.readPacketCounter(dev);
      if (c) results.push({ dnn, dev, rxPackets: c.rx, txPackets: c.tx });
    }
    return results;
  }

  private async readCounter(dev: string): Promise<{ rx: number; tx: number } | null> {
    try {
      const [rxRaw, txRaw] = await Promise.all([
        this.hostExecutor.readFile(`/proc/1/root/sys/class/net/${dev}/statistics/rx_bytes`),
        this.hostExecutor.readFile(`/proc/1/root/sys/class/net/${dev}/statistics/tx_bytes`),
      ]);
      const rx = parseInt(rxRaw.trim(), 10);
      const tx = parseInt(txRaw.trim(), 10);
      if (isNaN(rx) || isNaN(tx)) return null;
      return { rx, tx };
    } catch {
      // Device not present (e.g. DNN removed from upf.yaml) — skip silently,
      // this is expected churn, not an error.
      return null;
    }
  }

  private async readPacketCounter(dev: string): Promise<{ rx: number; tx: number } | null> {
    try {
      const [rxRaw, txRaw] = await Promise.all([
        this.hostExecutor.readFile(`/proc/1/root/sys/class/net/${dev}/statistics/rx_packets`),
        this.hostExecutor.readFile(`/proc/1/root/sys/class/net/${dev}/statistics/tx_packets`),
      ]);
      const rx = parseInt(rxRaw.trim(), 10);
      const tx = parseInt(txRaw.trim(), 10);
      if (isNaN(rx) || isNaN(tx)) return null;
      return { rx, tx };
    } catch {
      return null;
    }
  }

  private async sample(): Promise<void> {
    const devices = await this.getDnnDevices();
    const now = Date.now();
    const counters: Record<string, { rx: number; tx: number }> = {};
    for (const { dev } of devices) {
      const c = await this.readCounter(dev);
      if (c) counters[dev] = c;
    }

    if (this.lastSample) {
      const dtSec = (now - this.lastSample.ts) / 1000;
      if (dtSec > 0) {
        let upBytes = 0;
        let downBytes = 0;
        const perDnn: DnnBandwidth[] = [];
        for (const { dnn, dev } of devices) {
          const cur = counters[dev];
          const prev = this.lastSample.counters[dev];
          if (!cur || !prev) continue;
          // Counters only ever grow, but guard against a reset (interface
          // recreated) producing a negative delta.
          const drx = Math.max(0, cur.rx - prev.rx);
          const dtx = Math.max(0, cur.tx - prev.tx);
          upBytes += drx;
          downBytes += dtx;
          perDnn.push({
            dnn, dev,
            upMbps: (drx * 8) / (dtSec * 1_000_000),
            downMbps: (dtx * 8) / (dtSec * 1_000_000),
          });
        }
        this.latest = {
          upMbps: (upBytes * 8) / (dtSec * 1_000_000),
          downMbps: (downBytes * 8) / (dtSec * 1_000_000),
          perDnn,
          sampledAt: now,
        };
      }
    }

    this.lastSample = { ts: now, counters };
  }
}
