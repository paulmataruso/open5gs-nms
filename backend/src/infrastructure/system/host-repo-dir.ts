import { execFileSync } from 'child_process';

/**
 * The open5gs-nms checkout on the HOST: the compose project's working_dir,
 * read from the backend container's own label. Host-side scripts shipped in
 * the repo (backup-restore/easycore/*.sh) run from there through nsenter.
 * null when it cannot be established.
 */
export function hostRepoDir(): string | null {
  try {
    const dir = execFileSync('docker', ['inspect', 'open5gs-nms-backend', '--format',
      '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}'], { encoding: 'utf-8', timeout: 10000 }).trim();
    return dir && dir !== '<no value>' && dir.startsWith('/') ? dir : null;
  } catch {
    return null;
  }
}
