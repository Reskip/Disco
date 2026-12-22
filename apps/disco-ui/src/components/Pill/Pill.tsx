import type { ContextUsageSnapshot } from '@disco/core/types';
import {
  ClockCircleOutlined,
  PercentageOutlined,
  RobotOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import { Collapse, Popover, Tooltip, theme } from 'antd';
import type React from 'react';
import { resolveContextWindowPercentage } from '../../utils/contextWindow';
import { Tag } from '../Tag';
import { getModelDisplayName } from './modelDisplay';

export const PILL_COLORS = {
  token: 'default',
  model: 'default',
  session: 'default',
  success: 'green',
  error: 'red',
  warning: 'orange',
  processing: 'cyan',
} as const;

interface BasePillProps {
  size?: 'small' | 'default';
  style?: React.CSSProperties;
}

interface TokenCountPillProps extends BasePillProps {
  count: number;
  estimatedCost?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
}

export const TokenCountPill: React.FC<TokenCountPillProps> = ({
  count,
  estimatedCost,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheCreationTokens,
  style,
}) => {
  // Build detailed tooltip if breakdown is available
  const hasBreakdown = inputTokens !== undefined || outputTokens !== undefined;
  const tooltipContent = hasBreakdown ? (
    <div>
      {inputTokens !== undefined && <div>Input: {inputTokens.toLocaleString()}</div>}
      {outputTokens !== undefined && <div>Output: {outputTokens.toLocaleString()}</div>}
      {cacheReadTokens !== undefined && cacheReadTokens > 0 && (
        <div>Cache Read: {cacheReadTokens.toLocaleString()}</div>
      )}
      {cacheCreationTokens !== undefined && cacheCreationTokens > 0 && (
        <div>Cache Creation: {cacheCreationTokens.toLocaleString()}</div>
      )}
      {estimatedCost !== undefined && <div>Est. Cost: ${estimatedCost.toFixed(4)}</div>}
    </div>
  ) : estimatedCost !== undefined ? (
    `Est. Cost: $${estimatedCost.toFixed(4)}`
  ) : undefined;

  const pill = (
    <Tag icon={<ThunderboltOutlined />} color={PILL_COLORS.token} style={style}>
      {count.toLocaleString()}
    </Tag>
  );

  return tooltipContent ? <Tooltip title={tooltipContent}>{pill}</Tooltip> : pill;
};

interface ContextWindowPillProps extends BasePillProps {
  used: number;
  limit: number;
  // Optional: Full task metadata for detailed tooltip
  taskMetadata?: {
    model?: string;
    duration_ms?: number;
    // Agentic tool name (needed to normalize SDK response)
    agentic_tool?: string;
    // Raw SDK response - single source of truth for token accounting
    raw_sdk_response?: unknown;
    // Normalized SDK response - pre-computed by executor
    normalized_sdk_response?: {
      tokenUsage: {
        inputTokens: number;
        outputTokens: number;
        totalTokens: number;
        cacheReadTokens?: number;
        cacheCreationTokens?: number;
      };
      contextWindowLimit?: number;
      costUsd?: number;
      primaryModel?: string;
      durationMs?: number;
      contextUsageSnapshot?: ContextUsageSnapshot;
    };
  };
}

/**
 * Context Window Popover Content Component
 * Displays detailed token usage, breakdown, and metadata in a structured layout
 */
const ContextWindowPopoverContent: React.FC<{
  used: number;
  limit: number;
  percentage: number;
  taskMetadata?: ContextWindowPillProps['taskMetadata'];
}> = ({ used, limit, percentage, taskMetadata }) => {
  const { token } = theme.useToken();

  // Build collapsible items for advanced sections
  const advancedItems = [];

  // Get SDK response from task metadata
  const sdkResponse = taskMetadata?.raw_sdk_response;
  // Get normalized SDK response (pre-computed by executor)
  const normalized = taskMetadata?.normalized_sdk_response;

  // Add authoritative context usage from SDK's getContextUsage() if available
  const contextUsageSnapshot = normalized?.contextUsageSnapshot ?? null;

  if (contextUsageSnapshot) {
    advancedItems.push({
      key: 'sdk-context-usage',
      label: 'Context Window (SDK)',
      children: (
        <div style={{ fontSize: '0.9em', color: token.colorTextSecondary }}>
          <div>
            Used: <strong>{contextUsageSnapshot.totalTokens.toLocaleString()}</strong> tokens
          </div>
          <div>
            Limit: <strong>{contextUsageSnapshot.maxTokens.toLocaleString()}</strong> tokens
          </div>
          <div>
            Percentage: <strong>{contextUsageSnapshot.percentage}%</strong>
          </div>
          <div style={{ fontSize: '0.85em', color: token.colorTextTertiary, marginTop: 4 }}>
            Authoritative snapshot reported by the agent (Claude SDK getContextUsage() or Codex CLI
            token_count event).
          </div>
        </div>
      ),
    });
  }

  // Add per-model usage if available (Claude Code multi-model)
  // Check for modelUsage field (only Claude SDK has this)
  if (
    sdkResponse &&
    typeof sdkResponse === 'object' &&
    sdkResponse !== null &&
    'modelUsage' in sdkResponse &&
    sdkResponse.modelUsage
  ) {
    advancedItems.push({
      key: 'per-model',
      label: 'Per-Model Usage',
      children: (
        <div style={{ fontSize: '0.9em' }}>
          {Object.entries(sdkResponse.modelUsage).map(([modelId, usage]) => {
            return (
              <div key={modelId} style={{ marginBottom: 12 }}>
                <div style={{ fontWeight: 500, marginBottom: 4 }}>{modelId}</div>
                <div
                  style={{ marginLeft: 12, fontSize: '0.95em', color: token.colorTextSecondary }}
                >
                  <div>Input: {usage.inputTokens?.toLocaleString() || 0}</div>
                  <div>Output: {usage.outputTokens?.toLocaleString() || 0}</div>
                  {usage.cacheCreationInputTokens !== undefined &&
                    usage.cacheCreationInputTokens > 0 && (
                      <div>Cache creation: {usage.cacheCreationInputTokens.toLocaleString()}</div>
                    )}
                  {usage.cacheReadInputTokens !== undefined && usage.cacheReadInputTokens > 0 && (
                    <div>Cache read: {usage.cacheReadInputTokens.toLocaleString()}</div>
                  )}
                  <div style={{ marginTop: 4, fontWeight: 500, color: token.colorText }}>
                    Context limit: {usage.contextWindow?.toLocaleString() || 0}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      ),
    });
  }

  // Add raw SDK response as collapsible (exact, unaltered response)
  if (sdkResponse) {
    advancedItems.push({
      key: 'raw-sdk-response',
      label: '🔍 Raw SDK Response',
      children: (
        <pre
          style={{
            fontSize: '0.75em',
            fontFamily: token.fontFamilyCode,
            background: token.colorBgContainer,
            padding: 8,
            borderRadius: 4,
            overflowX: 'auto',
            maxHeight: 300,
            margin: 0,
            border: `1px solid ${token.colorBorder}`,
          }}
        >
          {JSON.stringify(sdkResponse, null, 2)}
        </pre>
      ),
    });
  }

  return (
    <div style={{ width: 400, maxWidth: '90vw' }}>
      {/* Primary info - always visible */}
      <div style={{ marginBottom: 16 }}>
        <div style={{ fontWeight: 600, fontSize: '1.05em', marginBottom: 8 }}>
          Context Window Usage
        </div>
        <div style={{ fontSize: '1.1em', fontFamily: token.fontFamilyCode }}>
          {used.toLocaleString()}
          {limit > 0 ? ` / ${limit.toLocaleString()}` : ''}{' '}
          {limit > 0 && <span style={{ color: token.colorTextSecondary }}>({percentage}%)</span>}
        </div>
        <div style={{ fontSize: '0.85em', color: token.colorTextTertiary, marginTop: 6 }}>
          {limit > 0
            ? 'Current context window snapshot'
            : 'Current context window snapshot (limit unknown)'}
        </div>
      </div>

      {/* Token breakdown - normalized from SDK response */}
      {normalized && (
        <div style={{ marginBottom: 16 }}>
          <div style={{ fontWeight: 500, marginBottom: 6 }}>Token Breakdown</div>
          <div style={{ fontSize: '0.9em', marginLeft: 12, color: token.colorTextSecondary }}>
            <div>Input: {normalized.tokenUsage.inputTokens.toLocaleString()}</div>
            <div>Output: {normalized.tokenUsage.outputTokens.toLocaleString()}</div>
            {(normalized.tokenUsage.cacheCreationTokens ?? 0) > 0 && (
              <div>
                Cache creation: {normalized.tokenUsage.cacheCreationTokens?.toLocaleString()}
              </div>
            )}
            {(normalized.tokenUsage.cacheReadTokens ?? 0) > 0 && (
              <div>Cache read: {normalized.tokenUsage.cacheReadTokens?.toLocaleString()}</div>
            )}
            <div style={{ marginTop: 4, fontWeight: 500, color: token.colorText }}>
              Total: {normalized.tokenUsage.totalTokens.toLocaleString()}
            </div>
          </div>
        </div>
      )}

      {/* Model & duration - compact */}
      {(taskMetadata?.model || taskMetadata?.duration_ms !== undefined) && (
        <div
          style={{
            fontSize: '0.85em',
            color: token.colorTextSecondary,
            paddingTop: 12,
            borderTop: `1px solid ${token.colorBorderSecondary}`,
            marginBottom: 16,
          }}
        >
          {taskMetadata?.model && (
            <div>
              Model: <span style={{ fontFamily: token.fontFamilyCode }}>{taskMetadata.model}</span>
            </div>
          )}
          {taskMetadata?.duration_ms !== undefined && (
            <div>Duration: {(taskMetadata.duration_ms / 1000).toFixed(2)}s</div>
          )}
        </div>
      )}

      {/* Advanced sections - collapsible */}
      {advancedItems.length > 0 && (
        <Collapse
          size="small"
          ghost
          items={advancedItems}
          style={{
            fontSize: '0.9em',
          }}
        />
      )}
    </div>
  );
};

export const ContextWindowPill: React.FC<ContextWindowPillProps> = ({
  used,
  limit,
  taskMetadata,
  style,
}) => {
  // Prefer the executor-supplied snapshot — its totalTokens/maxTokens are
  // authoritative (agent-reported), and its `percentage` matches the agent's
  // own "Context XX% used" display (e.g. Codex applies a baseline subtraction
  // that does NOT equal raw `used / limit`). Fall back to the explicit
  // used/limit props when no snapshot is available.
  const snapshot = taskMetadata?.normalized_sdk_response?.contextUsageSnapshot;
  const effectiveUsed = snapshot?.totalTokens ?? used;
  const effectiveLimit = snapshot?.maxTokens ?? limit;
  const hasLimit = effectiveLimit > 0;
  const percentage = hasLimit
    ? Math.round(resolveContextWindowPercentage(effectiveUsed, effectiveLimit, snapshot))
    : 0;

  // Color-code based on usage: green (<50%), yellow (50-80%), red (>80%)
  const getColor = () => {
    if (!hasLimit) return 'blue'; // Blue for unknown limit
    if (percentage < 50) return 'green';
    if (percentage < 80) return 'orange';
    return 'red';
  };

  const pill = (
    <Tag icon={<PercentageOutlined />} color={getColor()} style={style}>
      {hasLimit ? `${percentage}%` : '?'}
    </Tag>
  );

  return (
    <Popover
      content={
        <ContextWindowPopoverContent
          used={effectiveUsed}
          limit={effectiveLimit}
          percentage={percentage}
          taskMetadata={taskMetadata}
        />
      }
      title={null}
      trigger="hover"
      placement="top"
      mouseEnterDelay={0.3}
    >
      {pill}
    </Popover>
  );
};

interface ModelPillProps extends BasePillProps {
  model: string;
}

export const ModelPill: React.FC<ModelPillProps> = ({ model, style }) => {
  return (
    <Tag icon={<RobotOutlined />} color={PILL_COLORS.model} style={style}>
      {getModelDisplayName(model)}
    </Tag>
  );
};

interface ScheduledRunPillProps extends BasePillProps {
  scheduledRunAt: number;
}

export const ScheduledRunPill: React.FC<ScheduledRunPillProps> = ({ scheduledRunAt }) => {
  const { token } = theme.useToken();
  const runDate = new Date(scheduledRunAt);
  const displayTime = runDate.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  // Build detailed tooltip
  const tooltip = `Scheduled run at ${runDate.toLocaleString('en-US', {
    dateStyle: 'medium',
    timeStyle: 'medium',
  })}\nRun ID: ${scheduledRunAt}`;

  return (
    <span title={tooltip}>
      <Tag
        icon={<ClockCircleOutlined />}
        color={PILL_COLORS.processing}
        style={{ cursor: 'default' }}
      >
        <span style={{ fontFamily: token.fontFamilyCode, lineHeight: 1 }}>{displayTime}</span>
      </Tag>
    </span>
  );
};
