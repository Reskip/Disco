import type { MCPServer, Session, User } from '@disco-live/client';
import { clearComposerAttachmentDrafts } from '../components/SessionPanel/composerAttachmentStore';
import { clearQuestionDrafts } from '../components/Widgets/questionDrafts';
import { replaceIfChanged } from './discoMaps';
import { type DiscoState, discoStore } from './discoStore';

const setMap: DiscoState['setMap'] = (key, value) => discoStore.getState().setMap(key, value);

export function sessionCreated(session: Session): void {
  setMap('sessionById', (previous) => replaceIfChanged(previous, session.session_id, session));
}

export const sessionPatched = sessionCreated;

export function sessionRemoved(session: Session): void {
  clearComposerAttachmentDrafts(session.session_id);
  clearQuestionDrafts(session.session_id);
  setMap('sessionById', (previous) => {
    if (!previous.has(session.session_id)) return previous;
    const next = new Map(previous);
    next.delete(session.session_id);
    return next;
  });
  setMap('sessionMcpServerIds', (previous) => {
    if (!previous.has(session.session_id)) return previous;
    const next = new Map(previous);
    next.delete(session.session_id);
    return next;
  });
}

export function userCreated(user: User): void {
  setMap('userById', (previous) => replaceIfChanged(previous, user.user_id, user));
}

export const userPatched = userCreated;

export function userRemoved(user: User): void {
  setMap('userById', (previous) => {
    if (!previous.has(user.user_id)) return previous;
    const next = new Map(previous);
    next.delete(user.user_id);
    return next;
  });
}

export function mcpServerCreated(server: MCPServer): void {
  setMap('mcpServerById', (previous) => replaceIfChanged(previous, server.mcp_server_id, server));
}

export const mcpServerPatched = mcpServerCreated;

export function mcpServerRemoved(server: MCPServer): void {
  setMap('mcpServerById', (previous) => {
    if (!previous.has(server.mcp_server_id)) return previous;
    const next = new Map(previous);
    next.delete(server.mcp_server_id);
    return next;
  });
  setMap('userAuthenticatedMcpServerIds', (previous) => {
    if (!previous.has(server.mcp_server_id)) return previous;
    const next = new Set(previous);
    next.delete(server.mcp_server_id);
    return next;
  });
}

export function sessionMcpCreated(relationship: { session_id: string; mcp_server_id: string }) {
  setMap('sessionMcpServerIds', (prev) => {
    const sessionMcpIds = prev.get(relationship.session_id) || [];
    if (sessionMcpIds.includes(relationship.mcp_server_id)) return prev;

    const next = new Map(prev);
    next.set(relationship.session_id, [...sessionMcpIds, relationship.mcp_server_id]);
    return next;
  });
}

export function sessionMcpRemoved(relationship: { session_id: string; mcp_server_id: string }) {
  setMap('sessionMcpServerIds', (prev) => {
    const sessionMcpIds = prev.get(relationship.session_id) || [];
    const filtered = sessionMcpIds.filter((id) => id !== relationship.mcp_server_id);
    if (filtered.length === sessionMcpIds.length) return prev;

    const next = new Map(prev);
    if (filtered.length > 0) next.set(relationship.session_id, filtered);
    else next.delete(relationship.session_id);
    return next;
  });
}
