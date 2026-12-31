// The EasyCore UPF/SGW-U `performance:` block (EasyCore lib/dataplane/io-config.c).
//
// EasyCore parses this block strictly: an unknown key, a value out of range,
// or an EMPTY `performance:` mapping stops the NF from starting. So clearing
// the last field must remove the key entirely, which the backend's save only
// does for an explicit null (deepMerge lets null replace the key, and the
// null-cleanup pass then drops it). That is why the setter returns null.
//
// Pure and dependency-free so the rules are testable without React.

export type PerformanceNf = 'upf' | 'sgwu';

export interface PerformanceField {
  key: 'receive_batch' | 'transmit_batch' | 'receive_buffer' | 'transmit_buffer';
  label: string;
  min: number;
  max: number;
  help: string;
}

const MiB = 1024 * 1024;

const BATCH_HELP = 'Packets read or written per system call (1-32). Higher batches cut per-packet overhead under load; 1 is the stock behaviour.';
const BUFFER_HELP = 'Socket buffer in bytes (0-16777216; 0 = kernel default). Capped by the host net.core.rmem_max/wmem_max.';

/**
 * The fields that take effect with the socket backend (the only backend the
 * form offers). The SGW-U socket path does not batch, so it gets the buffers only.
 */
export function performanceFields(nf: PerformanceNf): PerformanceField[] {
  const buffers: PerformanceField[] = [
    { key: 'receive_buffer', label: 'Receive buffer (bytes)', min: 0, max: 16 * MiB, help: BUFFER_HELP },
    { key: 'transmit_buffer', label: 'Transmit buffer (bytes)', min: 0, max: 16 * MiB, help: BUFFER_HELP },
  ];
  if (nf === 'sgwu') return buffers;
  return [
    { key: 'receive_batch', label: 'Receive batch', min: 1, max: 32, help: BATCH_HELP },
    { key: 'transmit_batch', label: 'Transmit batch', min: 1, max: 32, help: BATCH_HELP },
    ...buffers,
  ];
}

export type PerformanceBlock = Record<string, unknown>;

/**
 * Parse what was typed for one field. '' means "unset"; anything that is not
 * a whole number inside the field's range is rejected (null) so the form can
 * ignore the keystroke rather than write a value the core refuses.
 */
export function parsePerformanceInput(field: PerformanceField, text: string): number | 'unset' | null {
  const t = text.trim();
  if (t === '') return 'unset';
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return n >= field.min && n <= field.max ? n : null;
}

/**
 * The block after setting one field. Returns null (delete the key) when no
 * key would remain, because an empty `performance:` is fatal.
 */
export function setPerformanceValue(
  current: PerformanceBlock | null | undefined,
  key: PerformanceField['key'],
  value: number | 'unset',
): PerformanceBlock | null {
  const next: PerformanceBlock = { ...(current ?? {}) };
  if (value === 'unset') delete next[key];
  else next[key] = value;
  return Object.keys(next).length === 0 ? null : next;
}

/** True when the file selects the native backend, which the form does not edit. */
export function isNativeBackend(current: PerformanceBlock | null | undefined): boolean {
  return current?.backend === 'native';
}

/**
 * What to put in the document for a block the setter returned. A null (remove)
 * is kept only when the file as loaded had a block, because only then is there
 * something on disk for the save to delete; otherwise the key is simply left
 * out, so the YAML preview does not show a `performance: null` that means nothing.
 */
export function performanceUpdate(
  next: PerformanceBlock | null,
  loaded: PerformanceBlock | null | undefined,
): PerformanceBlock | null | undefined {
  if (next !== null) return next;
  return loaded === undefined ? undefined : null;
}
