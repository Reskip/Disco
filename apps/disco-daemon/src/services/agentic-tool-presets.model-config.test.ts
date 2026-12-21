import { AgenticToolPresetRepository, UsersRepository } from '@disco/core/db';
import { describe, expect } from 'vitest';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { AgenticToolPresetsService } from './agentic-tool-presets';

describe('AgenticToolPresetsService exact model configuration', () => {
  dbTest('rejects retired presets before persistence', async ({ db }) => {
    const owner = await new UsersRepository(db).create({
      username: 'owner1',
      name: 'Preset owner',
    });
    const service = new AgenticToolPresetsService(db);

    await expect(
      service.create(
        {
          tool: 'opencode',
          name: 'Incomplete',
          configuration: { modelConfig: { mode: 'exact', model: 'gpt-test' } },
        },
        { user: owner } as never
      )
    ).rejects.toThrow(/unsupported agentic tool/i);
    expect(await new AgenticToolPresetRepository(db).find()).toHaveLength(0);
  });

  dbTest('normalizes and persists a complete Codex model', async ({ db }) => {
    const owner = await new UsersRepository(db).create({
      username: 'owner2',
      name: 'Preset owner',
    });
    const created = await new AgenticToolPresetsService(db).create(
      {
        tool: 'codex',
        name: 'Exact',
        configuration: {
          modelConfig: { mode: 'exact', model: 'gpt-test' },
        },
      },
      { user: owner } as never
    );

    expect(created.configuration.modelConfig).toMatchObject({
      mode: 'exact',
      model: 'gpt-test',
    });
  });
});
