import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useZoomableChartData } from '../useZoomableChartData';

interface P {
  label: string;
}
const mk = (n: number): P[] => Array.from({ length: n }, (_, i) => ({ label: `L${i}` }));
const at = (i: number | null | undefined) => ({ activeTooltipIndex: i });

describe('useZoomableChartData', () => {
  it('starts unzoomed with the full dataset and no selection', () => {
    const data = mk(5);
    const { result } = renderHook(() => useZoomableChartData(data));
    expect(result.current.displayData).toBe(data);
    expect(result.current.isZoomed).toBe(false);
    expect(result.current.selection).toBeNull();
  });

  it('shows a live selection by label while dragging, without zooming yet', () => {
    const data = mk(5);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(1)));
    expect(result.current.selection).toBeNull(); // zero-width until the mouse moves
    act(() => result.current.onMouseMove(at(3)));
    expect(result.current.selection).toEqual({ x1: 'L1', x2: 'L3' });
    expect(result.current.isZoomed).toBe(false);
  });

  it('zooms to the inclusive slice on mouse up', () => {
    const data = mk(6);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(1)));
    act(() => result.current.onMouseMove(at(3)));
    act(() => result.current.onMouseUp());
    expect(result.current.isZoomed).toBe(true);
    expect(result.current.displayData.map((p) => p.label)).toEqual(['L1', 'L2', 'L3']);
    expect(result.current.selection).toBeNull();
  });

  it('normalises a right-to-left drag', () => {
    const data = mk(6);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(4)));
    act(() => result.current.onMouseMove(at(2)));
    expect(result.current.selection).toEqual({ x1: 'L2', x2: 'L4' });
    act(() => result.current.onMouseUp());
    expect(result.current.displayData.map((p) => p.label)).toEqual(['L2', 'L3', 'L4']);
  });

  it('treats a plain click (no movement) as no zoom', () => {
    const data = mk(4);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(2)));
    act(() => result.current.onMouseUp());
    expect(result.current.isZoomed).toBe(false);
    expect(result.current.displayData).toBe(data);
  });

  it('ignores mouse down/move when the pointer is off the plot (null/undefined index or event)', () => {
    const data = mk(4);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(undefined));
    act(() => result.current.onMouseDown(at(null)));
    act(() => result.current.onMouseMove(at(2)));
    expect(result.current.selection).toBeNull();
    act(() => result.current.onMouseDown(at(1)));
    act(() => result.current.onMouseMove(at(undefined)));
    expect(result.current.selection).toBeNull();
    act(() => result.current.onMouseMove({}));
    expect(result.current.selection).toBeNull();
  });

  it('ignores mouse move when no drag was started', () => {
    const { result } = renderHook(() => useZoomableChartData(mk(4)));
    act(() => result.current.onMouseMove(at(3)));
    act(() => result.current.onMouseUp());
    expect(result.current.isZoomed).toBe(false);
  });

  it('resetZoom restores the full data', () => {
    const data = mk(6);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(0)));
    act(() => result.current.onMouseMove(at(2)));
    act(() => result.current.onMouseUp());
    expect(result.current.isZoomed).toBe(true);
    act(() => result.current.resetZoom());
    expect(result.current.isZoomed).toBe(false);
    expect(result.current.displayData).toBe(data);
  });

  it('drops zoom and an in-flight drag when the dataset changes', () => {
    // Index-based zoom applied to a new fetch would show a nonsensical slice.
    let data = mk(6);
    const { result, rerender } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(1)));
    act(() => result.current.onMouseMove(at(3)));
    act(() => result.current.onMouseUp());
    expect(result.current.isZoomed).toBe(true);
    act(() => result.current.onMouseDown(at(0)));
    act(() => result.current.onMouseMove(at(2)));
    data = mk(8);
    rerender();
    expect(result.current.isZoomed).toBe(false);
    expect(result.current.selection).toBeNull();
    expect(result.current.displayData).toBe(data);
  });

  it('handles empty data without throwing, even for a drag', () => {
    const data: P[] = [];
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(0)));
    act(() => result.current.onMouseMove(at(2)));
    expect(result.current.selection).toBeNull(); // data[idx] would be undefined
    act(() => result.current.onMouseUp());
    expect(result.current.displayData).toEqual([]);
  });

  it('single-point data can never zoom (a drag cannot span two indices)', () => {
    const data = mk(1);
    const { result } = renderHook(() => useZoomableChartData(data));
    act(() => result.current.onMouseDown(at(0)));
    act(() => result.current.onMouseMove(at(0)));
    expect(result.current.selection).toBeNull();
    act(() => result.current.onMouseUp());
    expect(result.current.isZoomed).toBe(false);
    expect(result.current.displayData).toEqual(data);
  });
});
