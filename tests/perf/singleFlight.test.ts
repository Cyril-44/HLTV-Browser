/**
 * Single-flight gate used by the engine's parked-page initialisation.
 */
import * as assert from 'node:assert/strict';
import { test } from 'node:test';

import { SingleFlight } from '../../src/util/singleFlight';

/** Lets pending microtasks (the gate starts its task on one) run. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('SingleFlight: concurrent callers share one run and the very same promise', async () => {
  const gate = new SingleFlight<number>();
  let runs = 0;
  let release!: (value: number) => void;
  const task = (): Promise<number> => {
    runs++;
    return new Promise<number>((resolve) => {
      release = resolve;
    });
  };
  const first = gate.run(task);
  const second = gate.run(task);
  const third = gate.run(task);
  assert.equal(second, first);
  assert.equal(third, first);
  await turn();
  assert.equal(runs, 1);
  release(7);
  assert.deepEqual(await Promise.all([first, second, third]), [7, 7, 7]);
  assert.equal(runs, 1);
});

test('SingleFlight: is not a cache — once settled, the next caller runs the task again', async () => {
  const gate = new SingleFlight<string>();
  let runs = 0;
  const task = async (): Promise<string> => String(++runs);
  assert.equal(await gate.run(task), '1');
  assert.equal(await gate.run(task), '2');
  assert.equal(runs, 2);
});

test('SingleFlight: a failure reaches every sharer and is forgotten for the next caller', async () => {
  const gate = new SingleFlight<number>();
  let runs = 0;
  const failing = async (): Promise<number> => {
    runs++;
    throw new Error('no browser available');
  };
  const shared = Promise.allSettled([gate.run(failing), gate.run(failing), gate.run(failing)]);
  const outcomes = await shared;
  assert.equal(runs, 1);
  assert.equal(outcomes.length, 3);
  for (const outcome of outcomes) {
    assert.equal(outcome.status, 'rejected');
    assert.match(String((outcome as PromiseRejectedResult).reason), /no browser available/);
  }
  // the gate is open again: the retry is a new run, not the remembered failure
  assert.equal(await gate.run(async () => ++runs), 2);
  assert.equal(runs, 2);
});

test('SingleFlight: the gate reopens before a rejected caller resumes, so an immediate retry starts fresh', async () => {
  const gate = new SingleFlight<number>();
  let runs = 0;
  const failOnce = async (): Promise<number> => {
    runs++;
    if (runs === 1) {
      throw new Error('launch lost the race');
    }
    return runs;
  };
  const retried = await gate.run(failOnce).catch(() => gate.run(failOnce));
  assert.equal(retried, 2);
  assert.equal(runs, 2);
});

test('SingleFlight: a task that throws synchronously is reported as a rejection and leaves nothing stuck', async () => {
  const gate = new SingleFlight<number>();
  const throwing = (): Promise<number> => {
    throw new TypeError('sync boom');
  };
  await assert.rejects(gate.run(throwing), /sync boom/);
  assert.equal(await gate.run(async () => 42), 42);
});
