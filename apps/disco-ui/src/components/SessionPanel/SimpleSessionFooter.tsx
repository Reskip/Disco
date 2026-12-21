import { PlusOutlined, SendOutlined } from '@ant-design/icons';
import type {
  AgenticToolCapabilities,
  AgenticToolName,
  DiscoClient,
  EffortLevel,
  Session,
} from '@disco-live/client';
import { getCodexCatalogSelectionError } from '@disco-live/client';
import { Button, Tooltip, Typography } from 'antd';
import React from 'react';
import { useCodexModels } from '../../hooks/useCodexModels';
import { MOBILE_COMPOSER_QUERY, useMediaQuery } from '../../hooks/useMediaQuery';
import type { ModelConfig } from '../ModelSelector';
import type { ModelSettings } from '../ModelSelector/ModelSettingsFields';
import { SessionOptions } from './SessionOptions';

export interface SimpleSessionFooterProps {
  session: Session & { agentic_tool: AgenticToolName };
  currentUserId?: string;
  client: DiscoClient | null;
  toolCaps?: AgenticToolCapabilities;
  tokenBreakdown: {
    total: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheCreation: number;
    cost: number;
  };
  modelConfig?: ModelConfig;
  effortLevel?: EffortLevel;
  serviceTier: 'default' | 'fast';
  isRunning: boolean;
  isStopping: boolean;
  stopRequestInFlight: boolean;
  hasInput: boolean;
  composerAttachmentUploading?: boolean;
  composerAttachmentUploadProgress?: number | null;
  connectionDisabled: boolean;
  promptInputSlot: React.ReactNode;
  onModelConfigChange: (config: ModelSettings) => void | Promise<void>;
  onAttachFiles: () => void;
  onSendPrompt: () => void;
  onStop: () => void;
}

export const SimpleSessionFooter = React.memo<SimpleSessionFooterProps>(
  ({
    session,
    currentUserId,
    client,
    toolCaps,
    modelConfig,
    effortLevel,
    serviceTier,
    isRunning,
    isStopping,
    stopRequestInFlight,
    hasInput,
    composerAttachmentUploading = false,
    composerAttachmentUploadProgress = null,
    connectionDisabled,
    promptInputSlot,
    onModelConfigChange,
    onAttachFiles,
    onSendPrompt,
    onStop,
  }) => {
    const codex = useCodexModels(
      client,
      session.agentic_tool === 'codex' && session.created_by === currentUserId
    );
    const modelError =
      session.agentic_tool === 'codex'
        ? getCodexCatalogSelectionError(codex.catalog, modelConfig)
        : undefined;
    const mobileComposer = useMediaQuery(MOBILE_COMPOSER_QUERY);
    const stopping = isStopping || stopRequestInFlight;
    const active = isRunning || stopping;
    const steering = session.agentic_tool === 'codex' && isRunning && !stopping;
    const showStop = active && (!hasInput || !steering);
    const action = steering ? '补充本轮' : '发送';
    const stopAction = isStopping ? '重试停止' : '停止';

    return (
      <div className={`disco-simple-composer${mobileComposer ? ' is-mobile-simplified' : ''}`}>
        {modelError && !steering && (
          <div role="status">
            <Typography.Text type="warning">{modelError}</Typography.Text>
          </div>
        )}
        <div className="disco-simple-composer-input">{promptInputSlot}</div>
        <div className="disco-simple-composer-toolbar">
          <Tooltip title="添加文件">
            <Button
              data-testid="upload-bar-btn"
              type="text"
              shape="circle"
              aria-label="添加文件"
              icon={<PlusOutlined />}
              disabled={connectionDisabled || composerAttachmentUploading}
              onClick={onAttachFiles}
            />
          </Tooltip>

          <div data-testid="session-controls" className="disco-simple-composer-controls">
            <SessionOptions
              key={session.session_id}
              session={session}
              codex={codex}
              client={client}
              currentUserId={currentUserId}
              toolCaps={toolCaps}
              modelConfig={modelConfig}
              effortLevel={effortLevel}
              serviceTier={serviceTier}
              isRunning={isRunning}
              connectionDisabled={connectionDisabled}
              onModelConfigChange={onModelConfigChange}
            />
            {showStop ? (
              <Tooltip key="stop" title={stopAction}>
                <Button
                  type="primary"
                  shape="circle"
                  aria-label={stopAction}
                  disabled={connectionDisabled}
                  loading={stopRequestInFlight}
                  icon={<span className="disco-composer-stop" aria-hidden="true" />}
                  onClick={(event) => {
                    if (event.detail < 2) onStop();
                  }}
                />
              </Tooltip>
            ) : (
              <Tooltip
                key="send"
                title={
                  composerAttachmentUploading
                    ? `${action}并等待附件就绪${composerAttachmentUploadProgress == null ? '' : `（${composerAttachmentUploadProgress}%）`}`
                    : action
                }
              >
                <Button
                  type="primary"
                  shape="circle"
                  aria-label={action}
                  disabled={connectionDisabled || !hasInput || Boolean(!steering && modelError)}
                  icon={<SendOutlined />}
                  onClick={onSendPrompt}
                />
              </Tooltip>
            )}
          </div>
        </div>
      </div>
    );
  }
);

SimpleSessionFooter.displayName = 'SimpleSessionFooter';
