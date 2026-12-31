// Which host stack this deployment runs: 'legacy' (upstream Open5GS, the
// NMS's own IMS templates on its Kamailio build, pyHSS 1.x, NMS-patched
// upstream VectorCore ePDG) or 'easycore' (the Easy5GCore stack: the
// EasyCore-gOpen5GS core, EasyIMS-derived IMS templates on the EasyCore
// Kamailio build, pyHSS 2.0.2 with the EasyIMS patches, and EasyCore-ePDG).
//
// THE RULE: every generator, template tree, revision constant and staleness
// check that differs between the two stacks selects on readStack(), and
// NOTHING else (never `open5gs-smfd -v`, never the presence of a directory).
// A missing or unreadable file means 'legacy'. That is what makes a plain
// `git pull && docker compose up -d` on an existing deployment a no-op for
// the host: nothing switches until the migration writes this file, and the
// migration writes it last, after every component is in place.
//
// The file lives at /etc/open5gs-nms/stack.json on the host (read through
// /proc/1/root from the backend container).
import * as fs from 'fs';

export type StackName = 'legacy' | 'easycore';

export interface StackComponent {
  ref: string;
  installedAt: string;
}

export interface StackState {
  stack: StackName;
  migratedAt?: string;
  // Directory holding the migration's rollback material.
  backupDir?: string;
  components?: Partial<Record<'core' | 'kamailio' | 'pyhss' | 'epdg' | 'imsTemplates', StackComponent>>;
}

export const STACK_FILE_HOST = '/etc/open5gs-nms/stack.json';
export const STACK_FILE = `/proc/1/root${STACK_FILE_HOST}`;

/** Pure: parse stack.json text. Anything not exactly 'easycore' is legacy. */
export function parseStack(text: string | null | undefined): StackState {
  if (!text) return { stack: 'legacy' };
  try {
    const raw = JSON.parse(text) as unknown;
    if (raw && typeof raw === 'object' && (raw as { stack?: unknown }).stack === 'easycore') {
      return raw as StackState;
    }
  } catch {
    // fall through: a corrupt file must never switch a host to easycore
  }
  return { stack: 'legacy' };
}

export function readStack(file: string = STACK_FILE): StackState {
  try {
    return parseStack(fs.readFileSync(file, 'utf-8'));
  } catch {
    return { stack: 'legacy' };
  }
}

export function isEasycore(file: string = STACK_FILE): boolean {
  return readStack(file).stack === 'easycore';
}

/**
 * Pure: why restoring a pre-migration snapshot must be refused, or null when
 * it is safe. A snapshot taken before the move to EasyCore holds the legacy
 * build of that component; restoring it over the EasyCore build removes what
 * the EasyCore configs depend on (for Kamailio: nghttp2, ipops, xhttp_prom and
 * the EasyIMS P-CSCF modules), so every service using it fails to start. A
 * snapshot taken after the migration is an EasyCore build and stays
 * restorable. With no recorded migration time the age cannot be established,
 * so an easycore host refuses rather than guesses.
 */
export function preMigrationRestoreBlockedReason(
  stack: StackState,
  snapshotTakenAt: string | null | undefined,
  component: string,
): string | null {
  if (stack.stack !== 'easycore') return null;
  const migrated = stack.migratedAt ? Date.parse(stack.migratedAt) : NaN;
  const taken = snapshotTakenAt ? Date.parse(snapshotTakenAt) : NaN;
  if (Number.isFinite(migrated) && Number.isFinite(taken) && taken >= migrated) return null;
  return `This host runs the EasyCore stack, and the ${component} snapshot on record predates the migration ` +
    `(it holds the legacy ${component} build). Restoring it would break the EasyCore services that use it. ` +
    `To leave EasyCore, roll back the whole stack with backup-restore/easycore/migrate-host.sh rollback instead.`;
}

/**
 * Shell guard for the legacy host-side patchers that rebuild an upstream
 * Open5GS daemon and copy it over /usr/bin (smf-late-csr, smf-gx-peerhost,
 * mme-dup-release-access-bearers). On an easycore host those fixes are NMS
 * patches compiled into the EasyCore-gOpen5GS build, and a patcher run would
 * overwrite a fork binary with an upstream one. Placed at the top of each
 * generated script so it holds for every caller (backend startup, IMS
 * Install), and read on the host itself at run time.
 */
export const EASYCORE_PATCHER_SKIP_GUARD = `if grep -qE '"stack"[[:space:]]*:[[:space:]]*"easycore"' ${STACK_FILE_HOST} 2>/dev/null; then
  echo "EasyCore stack: this fix is compiled into the EasyCore-gOpen5GS core build; skipping the upstream patcher."
  echo "==STEP:done=="
  exit 0
fi
`;
