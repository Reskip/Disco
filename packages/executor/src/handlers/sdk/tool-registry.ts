/**
 * Tool Runner Registry
 *
 * Centralized registry for all SDK tool runners.
 * Makes it easier to add new tools and ensures consistency.
 */

import { getAgenticToolIntegration } from '@disco/agentic-tools';
import type {
  ExecutorPulseKind,
  MessageSource,
  PermissionMode,
  SessionID,
  TaskID,
} from '@disco/core/types';
import type { ExecutorResult, ResolvedConfigSlice } from '../../payload-types.js';
import type { DiscoClient } from '../../services/feathers-client.js';

/**
 * Tool identifier
 */
export type Tool = 'codex';

/**
 * Tool runner function - executes via Feathers WebSocket
 */
export type ToolRunner = (params: {
  client: DiscoClient;
  sessionId: SessionID;
  taskId: TaskID;
  prompt: string;
  permissionMode?: PermissionMode;
  abortController: AbortController;
  messageSource?: MessageSource;
  agenticToolContext?: Record<string, unknown>;
  /** Daemon-resolved config slice. Undefined in legacy CLI mode. */
  resolvedConfig?: ResolvedConfigSlice;
  onPulse?: (kind: ExecutorPulseKind, detail?: string) => void;
}) => Promise<void>;

/**
 * Tool configuration
 */
export interface ToolConfig {
  /** Tool identifier */
  tool: Tool;
  /** Display name */
  name: string;
  /** Environment variable for API key */
  apiKeyEnvVar: string;
  /** Tool runner function */
  runner: ToolRunner;
}

export interface AgenticToolAuxiliaryInput {
  context: unknown;
  request: unknown;
  dryRun?: boolean;
}

export interface AgenticToolInteractiveChannel {
  emit(event: unknown): void;
  read(): Promise<unknown>;
}

export interface AgenticToolAuxiliaryAdapter {
  execute(input: AgenticToolAuxiliaryInput): Promise<ExecutorResult>;
  executeInteractive?(
    input: AgenticToolAuxiliaryInput,
    channel: AgenticToolInteractiveChannel
  ): Promise<ExecutorResult>;
}

const auxiliaryAdapters: Partial<Record<Tool, () => Promise<AgenticToolAuxiliaryAdapter>>> = {};

/**
 * Tool registry - centralized configuration for all tools
 */
// biome-ignore lint/complexity/noStaticOnlyClass: registry pattern groups related tool configuration
export class ToolRegistry {
  private static tools: Map<Tool, ToolConfig> = new Map();

  /**
   * Register a tool
   */
  static register(config: ToolConfig): void {
    ToolRegistry.tools.set(config.tool, config);
  }

  /**
   * Get tool configuration
   */
  static get(tool: Tool): ToolConfig | undefined {
    return ToolRegistry.tools.get(tool);
  }

  /**
   * Get all registered tools
   */
  static getAll(): Tool[] {
    return Array.from(ToolRegistry.tools.keys());
  }

  /**
   * Check if tool is registered
   */
  static has(tool: string): tool is Tool {
    return ToolRegistry.tools.has(tool as Tool);
  }

  /**
   * Get API key environment variable for tool
   */
  static getApiKeyEnvVar(tool: Tool): string {
    const config = ToolRegistry.get(tool);
    if (!config) {
      throw new Error(`Unknown tool: ${tool}`);
    }
    return config.apiKeyEnvVar;
  }

  /**
   * Execute tool
   */
  static async execute(
    tool: Tool,
    params: {
      client: DiscoClient;
      sessionId: SessionID;
      taskId: TaskID;
      prompt: string;
      permissionMode?: PermissionMode;
      abortController: AbortController;
      messageSource?: MessageSource;
      agenticToolContext?: Record<string, unknown>;
      resolvedConfig?: ResolvedConfigSlice;
      onPulse?: (kind: ExecutorPulseKind, detail?: string) => void;
    }
  ): Promise<void> {
    const config = ToolRegistry.get(tool);
    if (!config) {
      throw new Error(`Unknown tool: ${tool}`);
    }
    return config.runner(params);
  }

  static async executeAuxiliary(
    tool: Tool,
    input: AgenticToolAuxiliaryInput
  ): Promise<ExecutorResult> {
    const loader = auxiliaryAdapters[tool];
    if (!loader) {
      return {
        success: false,
        error: {
          code: 'AGENTIC_TOOL_AUXILIARY_UNSUPPORTED',
          message: `Agentic tool does not support auxiliary executor operations: ${tool}`,
        },
      };
    }
    return (await loader()).execute(input);
  }

  static async executeInteractiveAuxiliary(
    tool: Tool,
    input: AgenticToolAuxiliaryInput,
    channel: AgenticToolInteractiveChannel
  ): Promise<ExecutorResult> {
    const loader = auxiliaryAdapters[tool];
    if (!loader) {
      return {
        success: false,
        error: {
          code: 'AGENTIC_TOOL_AUXILIARY_UNSUPPORTED',
          message: `Agentic tool does not support auxiliary executor operations: ${tool}`,
        },
      };
    }
    const adapter = await loader();
    if (!adapter.executeInteractive) {
      return {
        success: false,
        error: {
          code: 'INTERACTIVE_COMMAND_UNSUPPORTED',
          message: `Agentic tool does not support interactive auxiliary operations: ${tool}`,
        },
      };
    }
    return adapter.executeInteractive(input, channel);
  }
}

/**
 * Initialize tool registry with all available tools
 */
export async function initializeToolRegistry(): Promise<void> {
  const codex = await import('./codex.js');
  // Register Codex
  ToolRegistry.register({
    tool: 'codex',
    name: getAgenticToolIntegration('codex').displayName,
    apiKeyEnvVar: getAgenticToolIntegration('codex').apiKeyName!,
    runner: codex.executeCodexTask,
  });
}
