import { Gauge } from 'lucide-react';
import {
  performanceFields, parsePerformanceInput, setPerformanceValue, isNativeBackend,
  type PerformanceNf, type PerformanceBlock,
} from './dataplane-performance';

interface Props {
  nf: PerformanceNf;
  value: PerformanceBlock | null | undefined;
  /** null removes the `performance:` key from the file. */
  onChange: (next: PerformanceBlock | null) => void;
}

/**
 * GTP-U I/O tuning for the EasyCore UPF and SGW-U. Shown only on the EasyCore
 * stack: the stock core does not know `performance:` and ignores it.
 */
export function DataplanePerformanceSection({ nf, value, onChange }: Props): JSX.Element {
  const native = isNativeBackend(value);
  const name = nf === 'upf' ? 'UPF' : 'SGW-U';
  return (
    <div>
      <h3 className="text-sm font-semibold font-display text-nms-accent mb-1 flex items-center gap-2">
        <Gauge className="w-4 h-4" aria-hidden="true" /> Performance (GTP-U I/O)
      </h3>
      <p className="text-xs text-nms-text-dim mb-3">
        Socket tuning for the {name}&apos;s user plane. Leave a field blank for the default. The {name} reads
        these only at start, so Apply restarts it; a value out of range would stop it starting, so the form
        refuses one.
      </p>
      {native && (
        <p className="text-xs text-nms-amber mb-3">
          This file selects the <span className="font-mono">native</span> backend. Its worker settings are not
          edited here; use the YAML editor.
        </p>
      )}
      <div className="grid grid-cols-2 gap-4">
        {performanceFields(nf).map((f) => {
          const id = `${nf}-perf-${f.key}`;
          const current = value?.[f.key];
          return (
            <div key={f.key}>
              <label htmlFor={id} className="nms-label">{f.label}</label>
              <input
                id={id}
                type="number"
                inputMode="numeric"
                min={f.min}
                max={f.max}
                className="nms-input font-mono text-sm w-full"
                value={typeof current === 'number' || typeof current === 'string' ? String(current) : ''}
                placeholder="default"
                onChange={(e) => {
                  const parsed = parsePerformanceInput(f, e.target.value);
                  if (parsed === null) return;
                  onChange(setPerformanceValue(value, f.key, parsed));
                }}
              />
              <p className="text-xs text-nms-text-dim mt-1">{f.help}</p>
            </div>
          );
        })}
      </div>
    </div>
  );
}
