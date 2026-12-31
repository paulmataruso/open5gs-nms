import { describe, it, expect } from 'vitest';
import {
  removalValue, parseWholeNumber, setS2b, restartCounterOn, restartCounterValue,
  reservationPriorityProblems, setTimer,
} from '../easycore-settings';

describe('removalValue', () => {
  it('nulls (deletes on save) only a key the loaded file had', () => {
    expect(removalValue(5)).toBeNull();
    expect(removalValue(false)).toBeNull();
    expect(removalValue(undefined)).toBeUndefined();
  });
});

describe('parseWholeNumber', () => {
  it('clears on blank and refuses anything outside the range', () => {
    expect(parseWholeNumber('', 1, 10)).toBe('unset');
    expect(parseWholeNumber('10', 1, 10)).toBe(10);
    for (const bad of ['0', '11', '-1', '2.5', 'x']) expect(parseWholeNumber(bad, 1, 10)).toBeNull();
  });
});

describe('setS2b', () => {
  it('drops a toggle switched off and removes an emptied block', () => {
    expect(setS2b(undefined, 'replace_cross_peer', true, undefined)).toEqual({ replace_cross_peer: true });
    expect(setS2b({ replace_cross_peer: true }, 'replace_cross_peer', false, undefined)).toBeUndefined();
    expect(setS2b({ echo_interval: 60 }, 'echo_interval', 'unset', { echo_interval: 60 })).toBeNull();
  });
});

describe('restart counter', () => {
  it('is on unless the file says false; on removes the key, off writes false', () => {
    expect(restartCounterOn(undefined)).toBe(true);
    expect(restartCounterOn({ restart_counter: false })).toBe(false);
    expect(restartCounterValue(false, undefined)).toBe(false);
    expect(restartCounterValue(true, false)).toBeNull();
    expect(restartCounterValue(true, undefined)).toBeUndefined();
  });
});

describe('reservationPriorityProblems', () => {
  it('flags a missing priority, a duplicate and an out-of-range level', () => {
    expect(reservationPriorityProblems([{ res_prio: 'PRIO_1', priority_level: 2 }])).toEqual([]);
    expect(reservationPriorityProblems([
      { res_prio: 'PRIO_1', priority_level: 2 }, { res_prio: 'PRIO_1', priority_level: 16 }, { priority_level: 3 },
    ])).toEqual(['Row 2: PRIO_1 is mapped twice', 'Row 2: ARP priority level must be 1-15', 'Row 3: choose a reservation priority']);
  });
});

describe('setTimer', () => {
  it('sets a value, keeping other timers', () => {
    expect(setTimer({ t3512: { value: 540 } }, 't3550', 6, undefined)).toEqual({ t3512: { value: 540 }, t3550: { value: 6 } });
  });
  it('clearing a timer that is on disk sends null so the save deletes it', () => {
    expect(setTimer({ t3512: { value: 540 }, t3550: { value: 6 } }, 't3550', 'unset', { t3512: { value: 540 }, t3550: { value: 6 } }))
      .toEqual({ t3512: { value: 540 }, t3550: null });
  });
  it('clearing a timer only added in the editor just drops it, and the block goes when empty', () => {
    expect(setTimer({ t3550: { value: 6 } }, 't3550', 'unset', undefined)).toBeUndefined();
    expect(setTimer({ t3550: { value: 6 } }, 't3550', 'unset', {})).toEqual({});
    expect(setTimer({ t3550: { value: 6 } }, 't3550', 'unset', { t3550: { value: 6 } })).toEqual({ t3550: null });
  });
});
