import { describe, it, expect } from 'vitest';
import {
  performanceFields, parsePerformanceInput, setPerformanceValue, isNativeBackend, performanceUpdate,
} from '../dataplane-performance';

describe('EasyCore dataplane performance fields', () => {
  it('offers batches only on the UPF (the SGW-U socket path does not batch)', () => {
    expect(performanceFields('upf').map(f => f.key)).toEqual(['receive_batch', 'transmit_batch', 'receive_buffer', 'transmit_buffer']);
    expect(performanceFields('sgwu').map(f => f.key)).toEqual(['receive_buffer', 'transmit_buffer']);
  });

  it('accepts whole numbers inside the core limits and refuses the rest', () => {
    const [batch] = performanceFields('upf');
    const buffer = performanceFields('upf')[2];
    expect(parsePerformanceInput(batch, '16')).toBe(16);
    expect(parsePerformanceInput(batch, ' ')).toBe('unset');
    for (const bad of ['0', '33', '-1', '1.5', '1e3', 'abc']) expect(parsePerformanceInput(batch, bad)).toBeNull();
    expect(parsePerformanceInput(buffer, '0')).toBe(0);
    expect(parsePerformanceInput(buffer, String(16 * 1024 * 1024))).toBe(16777216);
    expect(parsePerformanceInput(buffer, String(16 * 1024 * 1024 + 1))).toBeNull();
  });

  it('removes the whole block (null) when the last field is cleared, since an empty block is fatal', () => {
    expect(setPerformanceValue({ receive_batch: 8 }, 'receive_batch', 'unset')).toBeNull();
    expect(setPerformanceValue(undefined, 'receive_batch', 'unset')).toBeNull();
  });

  it('keeps keys it does not edit, including a native backend set by hand', () => {
    const next = setPerformanceValue({ backend: 'native', workers: 4 }, 'receive_buffer', 4194304);
    expect(next).toEqual({ backend: 'native', workers: 4, receive_buffer: 4194304 });
    expect(isNativeBackend(next)).toBe(true);
    expect(setPerformanceValue({ backend: 'native' }, 'receive_buffer', 'unset')).toEqual({ backend: 'native' });
  });
});

describe('performanceUpdate', () => {
  it('asks the save to delete only a block that was on disk', () => {
    expect(performanceUpdate(null, { receive_batch: 8 })).toBeNull();
    expect(performanceUpdate(null, undefined)).toBeUndefined();
    expect(performanceUpdate({ receive_batch: 8 }, undefined)).toEqual({ receive_batch: 8 });
  });
});
