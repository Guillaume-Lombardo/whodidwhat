import { describe, expect, it } from 'vitest';
import { Limiter } from '../src/git/process.js';

describe('Limiter', () => {
  it('never runs more than max tasks at once', async () => {
    const limiter = new Limiter(3);
    let active = 0;
    let peak = 0;
    const task = async (): Promise<void> => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 1));
      active--;
    };
    await Promise.all(Array.from({ length: 50 }, () => limiter.run(task)));
    // Interleave new submissions with releases.
    await Promise.all(
      Array.from({ length: 20 }, async (_, i) => {
        await new Promise((r) => setTimeout(r, i % 3));
        await limiter.run(task);
      }),
    );
    expect(peak).toBe(3);
  });

  it('propagates errors and frees the slot', async () => {
    const limiter = new Limiter(1);
    await expect(limiter.run(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    await expect(limiter.run(() => Promise.resolve(42))).resolves.toBe(42);
  });
});
