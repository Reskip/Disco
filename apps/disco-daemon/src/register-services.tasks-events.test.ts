import { feathers } from '@disco/core/feathers';
import { describe, expect, it, vi } from 'vitest';
import { registerSessionActions } from './register-actions.js';
import { TASKS_SERVICE_CUSTOM_EVENTS } from './services/tasks-events.js';
import { registerAuthenticatedRoute } from './utils/authorization.js';

describe('Tasks service transport events', () => {
  it('registers termination_requested at the Feathers transport boundary', () => {
    const app = feathers();
    app.use(
      'tasks',
      {
        async get() {
          return {};
        },
      },
      {
        methods: ['get'],
        events: [...TASKS_SERVICE_CUSTOM_EVENTS],
      }
    );

    const service = app.service('tasks') as unknown as Record<PropertyKey, unknown>;
    const options = Object.getOwnPropertySymbols(service)
      .map((symbol) => service[symbol])
      .find(
        (value): value is { events: string[]; serviceEvents: string[] } =>
          !!value && typeof value === 'object' && 'events' in value && 'serviceEvents' in value
      );
    if (!options) throw new Error('Feathers service registration options were not installed');
    expect(options.events).toContain('termination_requested');
    expect(options.serviceEvents).toContain('termination_requested');
  });
});

describe('Scoped stream forwarding', () => {
  it.each([
    ['messages', 'streaming:chunk'],
    ['tasks', 'tool:start'],
  ])('publishes %s updates only for the scoped task and tenant', async (path, event) => {
    const app = feathers();
    // Feathers without a transport has no publish adapter.
    app.mixins.push((service) => Object.assign(service, { publish: vi.fn() }));
    app.use(path, {
      async get() {
        return {};
      },
    });
    registerSessionActions(
      { app, requireAuth: async (ctx: unknown) => ctx } as never,
      { registerAuthenticatedRoute } as never
    );
    const route = app.service(`${path}/streaming`);
    const sent = vi.fn();
    app.service(path).on(event, sent);
    const params = {
      provider: 'socketio',
      user: { user_id: 'owner', role: 'member' },
      tenant: { tenant_id: 'tenant-a', source: 'auth_claim' },
      authentication: {
        strategy: 'jwt',
        payload: {
          type: 'executor-session',
          purpose: 'executor-task',
          session_id: 'session-a',
          task_id: 'task-a',
        },
      },
    };
    const data = { task_id: 'task-a', session_id: 'session-a' };
    await expect(
      route.create({ event, data }, { ...params, authentication: { strategy: 'jwt' } })
    ).rejects.toThrow(/executor token/);
    await expect(route.create({ event: 'created', data }, params)).rejects.toThrow(
      /Unknown streaming event/
    );
    await expect(
      route.create({ event, data: { ...data, task_id: 'other' } }, params)
    ).rejects.toThrow(/task scope/);
    expect(sent).not.toHaveBeenCalled();
    await route.create({ event, data }, params);
    expect(sent).toHaveBeenCalledOnce();
    expect(sent).toHaveBeenCalledWith(
      data,
      expect.objectContaining({
        path,
        event,
        params: expect.objectContaining({ tenant: params.tenant }),
      })
    );
  });
});
