import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isIdleHeartbeat } from './heartbeat.js';

const paused = {
  itemKey: 'e|tt7441658:2:4',
  endedAt: null,
  paused: true,
  positionMs: 304_638,
};

describe('isIdleHeartbeat', () => {
  it('skips a paused report that repeats the paused position', () => {
    assert.equal(
      isIdleHeartbeat(paused, {
        itemKey: paused.itemKey,
        paused: true,
        positionMs: 304_638,
      }),
      true
    );
  });

  it('writes the report that pauses (the session was playing)', () => {
    assert.equal(
      isIdleHeartbeat(
        { ...paused, paused: false },
        { itemKey: paused.itemKey, paused: true, positionMs: 304_638 }
      ),
      false
    );
  });

  it('writes a resume or a seek', () => {
    assert.equal(
      isIdleHeartbeat(paused, {
        itemKey: paused.itemKey,
        paused: false,
        positionMs: 304_638,
      }),
      false
    );
    assert.equal(
      isIdleHeartbeat(paused, {
        itemKey: paused.itemKey,
        paused: true,
        positionMs: 400_000,
      }),
      false
    );
  });

  it('writes when the session is new, closed or on another item', () => {
    const report = {
      itemKey: paused.itemKey,
      paused: true,
      positionMs: 304_638,
    };
    assert.equal(isIdleHeartbeat(null, report), false);
    assert.equal(isIdleHeartbeat({ ...paused, endedAt: 1 }, report), false);
    assert.equal(
      isIdleHeartbeat({ ...paused, itemKey: 'e|tt7441658:2:5' }, report),
      false
    );
  });

  it('writes a report without a position', () => {
    assert.equal(
      isIdleHeartbeat(paused, { itemKey: paused.itemKey, paused: true }),
      false
    );
  });
});
