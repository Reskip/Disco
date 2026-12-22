import * as path from 'node:path';
import { DISCO_MCP_METHOD_NAMES } from '@disco/core';
import { callSessionTool } from './session-mcp.js';
import { parsedOutputValues } from './tool-output.js';

export interface ArtifactPublicationToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
  output?: string | Array<Record<string, unknown>>;
  status?: string;
}

type FetchLike = typeof fetch;

const NATIVE_GENERATED_ARTIFACT_TOOLS = new Set([
  'image_generation',
  'audio_generation',
  'video_generation',
  'pdf_generation',
  'document_generation',
  'archive_generation',
]);

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function generatedPathsFromValue(value: unknown): string[] {
  const payload = record(value);
  if (!payload) return [];
  const paths: string[] = [];
  for (const key of ['savedPath', 'saved_path']) {
    const candidate = payload[key];
    if (typeof candidate === 'string' && candidate.trim()) paths.push(candidate.trim());
  }
  for (const key of ['savedPaths', 'saved_paths']) {
    const candidates = payload[key];
    if (!Array.isArray(candidates)) continue;
    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.trim()) paths.push(candidate.trim());
    }
  }
  const artifacts = payload.artifacts;
  if (payload.type === 'disco_generated_artifacts' && Array.isArray(artifacts)) {
    for (const artifact of artifacts) {
      const artifactPath = record(artifact)?.path;
      if (typeof artifactPath === 'string' && artifactPath.trim()) {
        paths.push(artifactPath.trim());
      }
    }
  }
  return paths;
}

function publicationOperation(toolUse: ArtifactPublicationToolUse): string | undefined {
  return toolUse.name.split('.').at(-1);
}

function isSuccessfulPublication(toolUse: ArtifactPublicationToolUse): boolean {
  if (toolUse.status === 'failed' || toolUse.status === 'error') return false;
  const operation = publicationOperation(toolUse);
  if (
    operation !== DISCO_MCP_METHOD_NAMES.filesPublish &&
    !(
      operation === DISCO_MCP_METHOD_NAMES.execute &&
      toolUse.input.tool_name === DISCO_MCP_METHOD_NAMES.filesPublish
    )
  ) {
    return false;
  }
  return parsedOutputValues(toolUse.output).some((value) => {
    const payload = record(value);
    return payload?.type === 'disco_file_publication' && payload.published === true;
  });
}

function publicationInputPaths(toolUse: ArtifactPublicationToolUse): string[] {
  const operation = publicationOperation(toolUse);
  const input =
    operation === DISCO_MCP_METHOD_NAMES.execute ? record(toolUse.input.arguments) : toolUse.input;
  const files = input?.files;
  if (!Array.isArray(files)) return [];
  return files.flatMap((candidate) => {
    const filePath = record(candidate)?.path;
    return typeof filePath === 'string' && filePath.trim() ? [filePath.trim()] : [];
  });
}

function comparablePath(filePath: string): string {
  const normalized = path.normalize(filePath).replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Return only host-declared generated artifacts. Shell output and ordinary
 * file changes are deliberately ignored: those remain explicitly published
 * by the Agent through disco_files_publish.
 */
export function generatedArtifactPathsFromToolUses(
  toolUses: ReadonlyArray<ArtifactPublicationToolUse>
): string[] {
  const alreadyPublished = new Set(
    toolUses.filter(isSuccessfulPublication).flatMap(publicationInputPaths).map(comparablePath)
  );
  const generated = new Map<string, string>();
  for (const toolUse of toolUses) {
    if (toolUse.status === 'failed' || toolUse.status === 'error') continue;
    const operation = publicationOperation(toolUse) ?? toolUse.name;
    const acceptsStructuredDeclaration = toolUse.name.startsWith('client.');
    if (!NATIVE_GENERATED_ARTIFACT_TOOLS.has(operation) && !acceptsStructuredDeclaration) {
      continue;
    }
    for (const value of parsedOutputValues(toolUse.output)) {
      const payload = record(value);
      if (acceptsStructuredDeclaration && payload?.type !== 'disco_generated_artifacts') {
        continue;
      }
      for (const filePath of generatedPathsFromValue(value)) {
        const key = comparablePath(filePath);
        if (!alreadyPublished.has(key)) generated.set(key, filePath);
      }
    }
  }
  return [...generated.values()];
}

function publicationSucceeded(value: unknown): boolean {
  const payload = record(value);
  return payload?.type === 'disco_file_publication' && payload.published === true;
}

function failureToolUse(id: string, files: string[], error: unknown): ArtifactPublicationToolUse {
  return {
    id,
    name: `disco.${DISCO_MCP_METHOD_NAMES.filesPublish}`,
    input: { files: files.map((filePath) => ({ path: filePath })), automatic: true },
    output: error instanceof Error ? error.message : String(error),
    status: 'failed',
  };
}

/**
 * Publish generated artifacts through the exact same authenticated,
 * session-owned MCP method used by Agents. The synthetic tool uses are fed
 * back into the existing attachment parser, keeping one result contract for
 * images, PDF, audio, video and ordinary files.
 */
export async function publishGeneratedArtifacts(input: {
  daemonUrl: string;
  sessionToken: string | undefined;
  filePaths: ReadonlyArray<string>;
  purpose?: 'tool-preview';
  fetchImpl?: FetchLike;
}): Promise<ArtifactPublicationToolUse[]> {
  const uniqueFiles = [
    ...new Map(input.filePaths.map((filePath) => [comparablePath(filePath), filePath])).values(),
  ];
  if (uniqueFiles.length === 0) return [];
  const fetchImpl = input.fetchImpl ?? fetch;
  const calls: ArtifactPublicationToolUse[] = [];
  for (let offset = 0; offset < uniqueFiles.length; offset += 20) {
    const files = uniqueFiles.slice(offset, offset + 20);
    const id = `disco-auto-publish-${offset / 20 + 1}`;
    if (!input.sessionToken) {
      calls.push(failureToolUse(id, files, new Error('当前会话缺少文件发布凭据')));
      continue;
    }
    try {
      const payload = await callSessionTool({
        daemonUrl: input.daemonUrl,
        sessionToken: input.sessionToken,
        id,
        name: DISCO_MCP_METHOD_NAMES.filesPublish,
        fetchImpl,
        args: {
          files: files.map((filePath) => ({ path: filePath })),
          ...(input.purpose ? { purpose: input.purpose } : {}),
        },
      });
      if (!publicationSucceeded(payload)) {
        throw new Error('文件发布服务未返回有效发布结果');
      }
      calls.push({
        id,
        name: `disco.${DISCO_MCP_METHOD_NAMES.filesPublish}`,
        input: { files: files.map((filePath) => ({ path: filePath })), automatic: true },
        output: JSON.stringify(payload),
        status: 'completed',
      });
    } catch (error) {
      calls.push(failureToolUse(id, files, error));
    }
  }
  return calls;
}
