/**
 * Language-model pricing: startup validation and costs of generated and streamed calls.
 */
import { Injectable } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import {
  AgentFunction,
  AiBudgetExceededError,
  AiConfigurationError,
  AiModule,
  type AiModelPricing,
  type AiUsage,
} from '../lib/index.js';
import { addUsage, costOf, ZERO_USAGE } from '../lib/utils/usage.util.js';
import { FakeModel } from '../lib/testing/index.js';
import { createAi } from './support/module.js';

@Injectable()
class PricingTools {
  @AgentFunction()
  tick() {
    return 'done';
  }
}

describe('language model pricing', () => {
  const modules: TestingModule[] = [];

  afterEach(async () => {
    await Promise.all(modules.splice(0).map((ref) => ref.close()));
  });

  const compile = async (pricing: unknown, asyncOptions = false) => {
    const model = new FakeModel([]);
    const options = { models: { priced: { model, pricing: pricing as AiModelPricing } } };
    const ref = await Test.createTestingModule({
      imports: [
        asyncOptions
          ? AiModule.forRootAsync({ useFactory: () => options })
          : AiModule.forRoot(options),
      ],
    }).compile();
    modules.push(ref);
    return ref;
  };

  describe.each(['input', 'output', 'cachedInput', 'cacheWriteInput'] as const)('pricing.%s', (field) => {
    it.each([-1, NaN, Infinity, -Infinity, '1', null])('rejects %s at startup', async (value) => {
      await expect(compile({ input: 1, output: 2, [field]: value })).rejects.toMatchObject({
        name: 'AiConfigurationError',
        message:
          `AiModule: the model "priced" pricing.${field} must be ` + 'a finite nonnegative number.',
      });
    });
  });

  it.each(['input', 'output'] as const)('requires pricing.%s', async (field) => {
    await expect(compile({ input: 1, output: 2, [field]: undefined })).rejects.toBeInstanceOf(
      AiConfigurationError,
    );
  });

  it.each([{ pricing: null }, { pricing: [] }, { pricing: '1' }, { pricing: 1 }])(
    'rejects malformed pricing $pricing',
    async ({ pricing }) => {
      await expect(compile(pricing)).rejects.toBeInstanceOf(AiConfigurationError);
    },
  );

  it('validates asynchronous configuration before a provider is called', async () => {
    await expect(compile({ input: NaN, output: 2 }, true)).rejects.toThrow(
      'the model "priced" pricing.input',
    );
  });

  it.each([
    undefined,
    { input: 0, output: 0 },
    { input: 0.1, output: 0.5, cachedInput: 0 },
    { input: 0.1, output: 0.5, cachedInput: 0.02 },
    { input: 4, output: 20, cachedInput: 0.2, cacheWriteInput: 5 },
  ])('accepts valid pricing %j without contacting a provider', async (pricing) => {
    await expect(compile(pricing)).resolves.toBeDefined();
  });

  it.each(['generateText', 'streamText'] as const)(
    '%s preserves cached-input costs and stops at the cost limit',
    async (method) => {
      const model = new FakeModel(() => ({
        toolCalls: [{ name: 'tick' }],
        usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 4 },
      }));
      const events: number[] = [];
      const { moduleRef, ai } = await createAi(
        {
          models: {
            default: {
              model,
              pricing: { input: 1_000_000, output: 2_000_000, cachedInput: 500_000 },
            },
          },
          onUsage: (event) => {
            events.push(event.cost!);
          },
        },
        { providers: [PricingTools] },
      );
      modules.push(moduleRef);

      const options = { prompt: 'Go', tools: ['tick'], budget: { maxCost: 28 } };
      const result =
        method === 'streamText' ? ai.streamText(options).result : ai.generateText(options);
      await expect(result).rejects.toBeInstanceOf(AiBudgetExceededError);
      expect(events).toEqual([28]); // 6 uncached + 4 * 0.5 cached + 10 * 2 output.
      expect(model.calls).toHaveLength(1);
    },
  );
  it.each(['generateText', 'streamText'] as const)(
    '%s reports cache-write tokens and charges them at pricing.cacheWriteInput',
    async (method) => {
      // Anthropic charges 1.25x the input price for the 5-minute cache: 1M written tokens cost 5, not 4.
      const model = new FakeModel([
        { text: 'ok', usage: { inputTokens: 1_000_000, outputTokens: 0, cacheWriteInputTokens: 1_000_000 } },
      ]);
      const { moduleRef, ai } = await createAi({
        models: { default: { model, pricing: { input: 4, output: 20, cachedInput: 0.2, cacheWriteInput: 5 } } },
      });
      modules.push(moduleRef);

      const result =
        method === 'streamText' ? await ai.streamText({ prompt: 'Go' }).result : await ai.generateText({ prompt: 'Go' });
      expect(result.usage).toMatchObject({ inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteInputTokens: 1_000_000 });
      expect(result.cost).toBe(5);
    },
  );

  it('charges uncached, cached and cache-write input tokens each at their price, and stops at the cost limit', async () => {
    const model = new FakeModel(() => ({
      toolCalls: [{ name: 'tick' }],
      usage: { inputTokens: 10, outputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 3 },
    }));
    const events: number[] = [];
    const { moduleRef, ai } = await createAi(
      {
        models: {
          default: {
            model,
            pricing: { input: 1_000_000, output: 2_000_000, cachedInput: 500_000, cacheWriteInput: 2_000_000 },
          },
        },
        onUsage: (event) => {
          events.push(event.cost!);
        },
      },
      { providers: [PricingTools] },
    );
    modules.push(moduleRef);

    const result = ai.generateText({ prompt: 'Go', tools: ['tick'], budget: { maxCost: 30 } });
    await expect(result).rejects.toBeInstanceOf(AiBudgetExceededError);
    expect(events).toEqual([31]); // 3 uncached + 4 * 0.5 cached + 3 * 2 written + 10 * 2 output.
    expect(model.calls).toHaveLength(1);
  });

  it('charges cache-write tokens at pricing.input without pricing.cacheWriteInput', async () => {
    const model = new FakeModel([{ text: 'ok', usage: { inputTokens: 10, outputTokens: 0, cacheWriteInputTokens: 6 } }]);
    const { moduleRef, ai } = await createAi({ models: { default: { model, pricing: { input: 1_000_000, output: 0 } } } });
    modules.push(moduleRef);

    const result = await ai.generateText({ prompt: 'Go' });
    expect(result.cost).toBe(10);
  });
});

describe('addUsage', () => {
  it('reads a usage journaled without cacheWriteInputTokens as 0', () => {
    const journaled: AiUsage = { inputTokens: 5, outputTokens: 0, totalTokens: 5, cachedInputTokens: 0, reasoningTokens: 0 };
    const usage = addUsage(journaled, { ...ZERO_USAGE, inputTokens: 7, cacheWriteInputTokens: 2 });
    expect(usage).toMatchObject({ inputTokens: 12, cacheWriteInputTokens: 2 });
  });
});

describe('costOf', () => {
  const pricing: AiModelPricing = { input: 1, output: 2, cachedInput: 0.5, cacheWriteInput: 3 };

  it('prices a usage without cacheWriteInputTokens as before cache writes were counted', () => {
    // Built by hand, as code written against the earlier AiUsage does.
    const usage: AiUsage = { inputTokens: 1_000, outputTokens: 100, totalTokens: 1_100, cachedInputTokens: 400, reasoningTokens: 0 };
    // 600 uncached * 1 + 400 cached * 0.5 + 100 output * 2.
    expect(costOf(usage, pricing)).toBe(1_000 / 1_000_000);
    expect(costOf(usage, pricing)).toBe(costOf({ ...usage, cacheWriteInputTokens: 0 }, pricing));
  });

  it('caps cache-write tokens at the input tokens not read from the cache', () => {
    const usage: AiUsage = { ...ZERO_USAGE, inputTokens: 10, cachedInputTokens: 8, cacheWriteInputTokens: 5 };
    // 2 written * 3 + 8 cached * 0.5.
    expect(costOf(usage, pricing)).toBe(10 / 1_000_000);
  });
});
