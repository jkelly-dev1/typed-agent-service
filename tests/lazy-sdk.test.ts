import { expect, it, vi } from 'vitest';
import { testApp } from './helpers.js';

const loaded = vi.hoisted(() => [] as string[]);
vi.mock('openai', () => (loaded.push('openai'), { default: class {} }));
vi.mock('@anthropic-ai/sdk', () => (loaded.push('anthropic'), { default: class {} }));

it('loads neither provider SDK in mock mode', async () => {
  const app = testApp();
  const res = await app.inject({ method: 'POST', url: '/v1/chat', payload: { message: 'calc: 1+1' } });
  await app.close();
  expect(res.statusCode).toBe(200);
  expect(loaded).toEqual([]);
  // The probe works: importing one is seen.
  await import('openai');
  expect(loaded).toEqual(['openai']);
});
