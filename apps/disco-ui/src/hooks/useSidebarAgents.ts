import type { Agent, DiscoClient } from '@disco-live/client';
import { useLayoutEffect, useState } from 'react';
import { peekView, readView, viewScope, writeView } from '../utils/viewCache';
import { visibleAgents, watchSidebarConnection } from './sidebarSnapshots';

const key = 'sidebar:agents';
const empty: Agent[] = [];

export function useSidebarAgents(
  client: DiscoClient | null,
  owner: string | undefined,
  showError: (message: string) => void
) {
  const scope = viewScope();
  const [data, setData] = useState<{ owner: string; scope?: object; agents: Agent[] }>();
  useLayoutEffect(() => {
    if (!owner) {
      setData(undefined);
      return;
    }
    let disposed = false;
    let generation = 0;
    let loaded = false;
    let agents = new Map<string, Agent>();
    // Reapply changes received after the request started, including deletions
    // that arrived before the local read or the first server snapshot.
    const pending = new Map<string, Agent | null>();
    const current = () => !disposed && scope === viewScope();
    const publish = (persist: boolean) => {
      const rows = Array.from(agents.values());
      setData({ owner, scope, agents: rows });
      if (persist && scope) {
        void writeView(
          key,
          rows.map((item) => ({
            agent_id: item.agent_id,
            created_by: owner,
            display_name: item.display_name,
            emoji: item.emoji,
            avatar_url: item.avatar_url,
            description: item.description,
            archived: false,
            created_at: item.created_at,
            updated_at: item.updated_at,
            state: item.state,
            workspace_path: '',
            error_message: null,
          }))
        );
      }
    };
    const update = (id: string, agent: Agent | null) => {
      if (agent) agents.set(id, agent);
      else agents.delete(id);
    };
    const replace = (rows: Agent[], fromCache: boolean) => {
      agents = new Map(visibleAgents(rows, owner).map((a) => [a.agent_id, a]));
      for (const [id, row] of pending) update(id, row);
      publish(!fromCache || pending.size > 0);
    };
    const restore = (rows?: Agent[]) => {
      if (!current() || loaded || !Array.isArray(rows)) return;
      replace(rows, true);
    };
    const cached = peekView<Agent[]>(key);
    if (cached) restore(cached);
    else void readView<Agent[]>(key).then(restore);

    const service = client?.service('agents');
    const reload = () => {
      if (!service || !current()) return;
      const request = ++generation;
      pending.clear();
      void service
        .findAll()
        .then((rows) => {
          if (!current() || request !== generation) return;
          loaded = true;
          replace(rows, false);
          pending.clear();
        })
        .catch((error) => {
          if (current() && request === generation)
            showError(`加载智能体失败：${error instanceof Error ? error.message : String(error)}`);
        });
    };
    const change = (row: Agent, removed: boolean) => {
      if (!current() || (row.created_by && row.created_by !== owner)) return;
      const agent = removed || row.archived ? null : row;
      pending.set(row.agent_id, agent);
      update(row.agent_id, agent);
      publish(true);
    };
    const upsert = (agent: Agent) => change(agent, false);
    const remove = (agent: Agent) => change(agent, true);
    service?.on('created', upsert);
    service?.on('patched', upsert);
    service?.on('updated', upsert);
    service?.on('removed', remove);
    const stop =
      client &&
      watchSidebarConnection(
        client,
        () => {
          generation++;
        },
        reload
      );
    return () => {
      disposed = true;
      service?.removeListener('created', upsert);
      service?.removeListener('patched', upsert);
      service?.removeListener('updated', upsert);
      service?.removeListener('removed', remove);
      stop?.();
    };
  }, [client, owner, scope, showError]);
  return data && data.owner === owner && data.scope === scope ? data.agents : empty;
}
