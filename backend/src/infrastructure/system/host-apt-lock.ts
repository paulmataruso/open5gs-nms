/**
 * Make every apt-get the NMS runs on the host WAIT for the package locks
 * instead of failing the moment another apt or dpkg holds them.
 *
 * Found on a fresh host, 2027-01-01: starting the PSTN install while the
 * VoWiFi install was running killed VoWiFi at
 * `E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process
 * ...`, and the job was marked failed. unattended-upgrades and apt-daily do
 * the same to any install an operator starts during a fresh host's first
 * hour, with no other process of ours involved.
 *
 * The NMS runs apt-get from ~90 call sites in ~37 files, plus the build
 * scripts it generates. All of them run on the HOST (nsenter), so one apt
 * configuration drop-in there covers every one, and any call added later,
 * where a per-call `-o DPkg::Lock::Timeout=` would miss the next one written.
 * apt >= 1.9.11 honours it for the frontend lock, the dpkg lock and the
 * lists lock (`apt-get update`). It does not cover a bare `dpkg -i`, which
 * has no lock wait at all -- so the NMS installs local .debs through
 * `apt-get install ./x.deb` instead (see ocs-controller.ts).
 *
 * 1800s matches the streaming-install nginx timeout: a wait longer than the
 * browser connection would outlive the request anyway.
 */
import { nsenter } from '../network/dummy-interface';

export const APT_LOCK_CONF_PATH = '/etc/apt/apt.conf.d/90open5gs-nms-lock-timeout';
export const APT_LOCK_TIMEOUT_SECONDS = 1800;
export const APT_LOCK_CONF_CONTENT =
  '// Written by open5gs-nms: wait for the package locks rather than failing\n' +
  '// while another install, apt-daily or unattended-upgrades holds them.\n' +
  `DPkg::Lock::Timeout "${APT_LOCK_TIMEOUT_SECONDS}";\n`;

/** Writes the drop-in when it is absent or different. Never throws. */
export async function ensureHostAptLockWait(): Promise<'present' | 'written' | 'failed'> {
  const current = await nsenter('cat', [APT_LOCK_CONF_PATH], 5000).then(r => r.stdout).catch(() => null);
  if (current === APT_LOCK_CONF_CONTENT) return 'present';
  const b64 = Buffer.from(APT_LOCK_CONF_CONTENT).toString('base64');
  return nsenter('sh', ['-c', `echo '${b64}' | base64 -d > ${APT_LOCK_CONF_PATH}.tmp && chmod 0644 ${APT_LOCK_CONF_PATH}.tmp && mv ${APT_LOCK_CONF_PATH}.tmp ${APT_LOCK_CONF_PATH}`], 5000)
    .then(() => 'written' as const)
    .catch(() => 'failed' as const);
}
