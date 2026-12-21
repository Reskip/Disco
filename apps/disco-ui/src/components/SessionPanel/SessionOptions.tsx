import {
  BulbOutlined,
  CheckOutlined,
  DashboardOutlined,
  DownOutlined,
  LockOutlined,
} from '@ant-design/icons';
import { codexModelDisplayName, getCodexCatalogSelectionError } from '@disco-live/client';
import { Button, Popover, Typography, theme } from 'antd';
import { type KeyboardEvent, useEffect, useId, useRef, useState } from 'react';
import type { useCodexModels } from '../../hooks/useCodexModels';
import { MOBILE_COMPOSER_QUERY, useMediaQuery } from '../../hooks/useMediaQuery';
import { getDiscoPortalContainer } from '../../utils/portalContainer';
import { getPreferredReasoningEffort } from '../../utils/reasoningEffort';
import { useEffortLabel, useEffortOptions } from '../EffortSelector/EffortSelector';
import { ModelSelector } from '../ModelSelector';
import type { ModelSettings } from '../ModelSelector/ModelSettingsFields';
import {
  curateModelOptions,
  getModelDisplayName,
  getModelSelectorFallbackModel,
} from '../ModelSelector/modelDefaults';
import type { SimpleSessionFooterProps } from './SimpleSessionFooter';

type Props = Pick<
  SimpleSessionFooterProps,
  | 'session'
  | 'currentUserId'
  | 'client'
  | 'toolCaps'
  | 'modelConfig'
  | 'effortLevel'
  | 'serviceTier'
  | 'connectionDisabled'
  | 'onModelConfigChange'
  | 'isRunning'
> & { codex: ReturnType<typeof useCodexModels> };

const titles = { model: '选择模型', effort: '思考深度', speed: '响应速度' };
type Field = keyof typeof titles;
const speeds = { default: '普通', fast: '快速' } as const;

// Keep presentation separate from the exact provider ID and effort sent to Codex.
function displayModel(name: string) {
  return codexModelDisplayName(name).replace(
    /^gpt-(\d+(?:\.\d+)?)[- ](sol|astra|terra|luna)$/i,
    (_, version, family: string) =>
      `GPT-${version} ${family[0].toUpperCase()}${family.slice(1).toLowerCase()}`
  );
}

function displayEffort(label: string) {
  return /^(max|ultra)$/i.test(label) ? label.toUpperCase() : label;
}

function focusChoice(id: string) {
  const panel = document.getElementById(id);
  const selected =
    panel?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
    panel?.querySelector<HTMLButtonElement>('button[aria-pressed]');
  selected?.focus({ preventScroll: true });
  selected?.scrollIntoView?.({ block: 'nearest' });
}

export function SessionOptions({
  session,
  currentUserId,
  client,
  toolCaps,
  modelConfig: savedConfig,
  effortLevel,
  serviceTier: savedTier,
  connectionDisabled,
  onModelConfigChange,
  isRunning,
  codex,
}: Props) {
  const { token } = theme.useToken();
  const tool = session.agentic_tool;
  const isCodex = tool === 'codex';
  const managed = Boolean(session.agentic_tool_preset_id);
  const mobile = useMediaQuery(MOBILE_COMPOSER_QUERY);
  const catalogEnabled = session.created_by === currentUserId;
  const { catalog } = codex;
  const awaiting = isCodex && client && catalogEnabled && !codex.resolved;
  const version = JSON.stringify([savedConfig, savedTier, session.model_config?.updated_at]);
  // The session event can arrive after the save resolves. Keep the selection
  // visible until a newer session version becomes authoritative.
  const [selection, setSelection] = useState<{ version: string; config: ModelSettings }>();
  const optimistic = selection?.version === version ? selection.config : undefined;
  const modelConfig = optimistic ?? savedConfig;
  const serviceTier = optimistic?.serviceTier ?? savedTier;
  const model =
    modelConfig?.model || (isCodex ? catalog.default : getModelSelectorFallbackModel(tool, []));
  const entry = isCodex ? catalog.models.find((item) => item.id === model) : undefined;
  const modelName = getModelDisplayName(tool, model);
  const label = (isCodex ? displayModel(entry?.displayName || modelName) : modelName) || '默认模型';
  const levels = entry?.supportedReasoningEfforts ?? toolCaps?.reasoningEffortLevels;
  const effort =
    modelConfig?.effort ??
    entry?.defaultReasoningEffort ??
    effortLevel ??
    getPreferredReasoningEffort(levels, toolCaps?.defaultReasoningEffort);
  const depth = displayEffort(useEffortLabel(effort) ?? '默认');
  const effortOptions = useEffortOptions(levels);
  const [popup, setPopup] = useState<{ field: Field; version: string }>();
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const row = useRef<HTMLFieldSetElement>(null);
  const panelId = useId();
  const [error, setError] = useState<string>();
  const stale = popup && popup.version !== version;
  const notice = managed
    ? '此对话由预设管理，设置只读。'
    : connectionDisabled
      ? '连接已断开，恢复后可修改。'
      : stale
        ? '对话设置已在别处更改，请重新打开。'
        : awaiting && (popup?.field !== 'speed' || !modelConfig?.model)
          ? '正在获取模型列表…'
          : undefined;
  const current: ModelSettings = {
    mode: 'alias',
    ...modelConfig,
    model,
    ...(isCodex ? { serviceTier } : {}),
  };

  // The catalog may arrive after the popover has finished opening.
  useEffect(() => {
    if (!notice && popup) focusChoice(`${panelId}-${popup.field}`);
  }, [notice, popup, panelId]);

  const close = () => {
    row.current
      ?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')
      ?.focus({ preventScroll: true });
    setPopup(undefined);
  };

  const apply = async (change: Partial<ModelSettings>) => {
    if (!popup || notice || savingRef.current) return;
    const next = { ...current, ...change };
    const validation = isCodex ? getCodexCatalogSelectionError(catalog, next) : undefined;
    if (!next.model || validation) {
      setError(validation ?? '请选择模型。');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    setError(undefined);
    setSelection({ version, config: next });
    close();
    try {
      await onModelConfigChange(next);
    } catch (reason) {
      setSelection(selection);
      setPopup(popup);
      setError(reason instanceof Error ? reason.message : '保存失败，请重试。');
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  function selectModel(id: string) {
    const target = catalog.models.find((item) => item.id === id);
    const supported = target?.supportedReasoningEfforts;
    const keep =
      effort && effort !== 'persistent' && (!supported?.length || supported.includes(effort));
    return apply({
      mode: 'alias',
      model: id,
      effort: keep
        ? effort
        : (target?.defaultReasoningEffort ?? getPreferredReasoningEffort(supported)),
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLFieldSetElement>) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      event.preventDefault();
      if (!savingRef.current) close();
      return;
    }
    if (!(event.target instanceof HTMLButtonElement)) return;
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')
    );
    const index = buttons.indexOf(event.target);
    if (index < 0) return;
    const columns = popup?.field === 'effort' ? 2 : 1;
    const destinations: Record<string, number> = {
      ArrowDown: index + columns,
      ArrowUp: index - columns,
      ArrowLeft: index - 1,
      ArrowRight: index + 1,
      Home: 0,
      End: buttons.length - 1,
    };
    const dest = destinations[event.key];
    if (typeof dest !== 'number') return;
    event.preventDefault();
    event.stopPropagation();
    buttons[Math.max(0, Math.min(buttons.length - 1, dest))]?.focus();
  }

  const choice = (
    key: string,
    text: string,
    selected: boolean,
    choose: () => void,
    description?: string
  ) => (
    <Button
      type="text"
      className="disco-option-choice"
      key={key}
      autoInsertSpace={false}
      aria-pressed={selected}
      title={description}
      aria-description={description}
      onClick={() => (selected ? close() : choose())}
    >
      <span>{text}</span>
      {selected && <CheckOutlined aria-hidden />}
    </Button>
  );

  function choices(field: Field) {
    if (field === 'speed')
      return (
        <>
          {choice('default', speeds.default, serviceTier === 'default', () =>
            apply({ serviceTier: 'default' })
          )}
          {choice('fast', speeds.fast, serviceTier === 'fast', () =>
            apply({ serviceTier: 'fast' })
          )}
        </>
      );
    if (field === 'effort')
      return effortOptions.map((item) =>
        choice(
          item.value,
          displayEffort(item.label),
          item.value === effort,
          () => apply({ effort: item.value }),
          item.description
        )
      );
    if (!isCodex)
      return (
        <ModelSelector
          compact
          mobile={mobile}
          agentic_tool={tool}
          client={client}
          catalogEnabled={catalogEnabled}
          value={current}
          getPopupContainer={(node) => node.parentElement ?? getDiscoPortalContainer()}
          onChange={(selection) => apply(selection)}
        />
      );
    const visible = curateModelOptions(
      tool,
      catalog.models.filter((item) => !item.hidden),
      catalog.default
    );
    return visible.map((item) =>
      choice(item.id, displayModel(item.displayName), item.id === model, () => selectModel(item.id))
    );
  }

  const trigger = (field: Field, text: string) => {
    const open = popup?.field === field;
    // The closing popover can still be mounted when the next one opens.
    const id = `${panelId}-${field}`;
    const title = titles[field];
    const icon =
      field === 'effort' ? <BulbOutlined /> : field === 'speed' ? <DashboardOutlined /> : null;
    return (
      <Popover
        trigger="click"
        open={open}
        placement="top"
        arrow={false}
        destroyOnHidden
        getPopupContainer={getDiscoPortalContainer}
        styles={{ container: { padding: token.paddingXS } }}
        afterOpenChange={(visible) => {
          if (visible && open && document.activeElement?.getAttribute('aria-controls') === id)
            focusChoice(id);
        }}
        onOpenChange={(next) => {
          if (savingRef.current) return;
          if (next) {
            setError(undefined);
            setPopup({ field, version });
          } else {
            setPopup((previous) => (previous?.field === field ? undefined : previous));
          }
        }}
        content={
          <fieldset
            className="disco-option-panel"
            data-field={field}
            id={id}
            aria-label={title}
            onKeyDown={onKeyDown}
          >
            <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
              {title}
            </Typography.Text>
            {notice ? (
              <div role="status">{notice}</div>
            ) : (
              <div className="disco-option-choices" inert={saving}>
                {open && choices(field)}
              </div>
            )}
            {error && !notice && (
              <div role="alert">
                <Typography.Text type="danger">{error}</Typography.Text>
              </div>
            )}
            {!notice &&
              field === 'model' &&
              isCodex &&
              client &&
              catalogEnabled &&
              !codex.loading &&
              catalog.source !== 'dynamic' && (
                <div role="status">暂时无法更新模型列表，已保留原选择。</div>
              )}
            {!notice && isRunning && isCodex && (
              <Typography.Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                从下一轮开始生效
              </Typography.Text>
            )}
          </fieldset>
        }
      >
        <Button
          type="text"
          autoInsertSpace={false}
          data-testid={`${field}-chip`}
          className={`disco-option-trigger disco-option-${field}`}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-label={`${title}，${text}${managed ? '，由预设管理' : ''}`}
          title={`${title} · ${text}`}
        >
          {icon && (
            <span className="disco-option-icon" aria-hidden>
              {icon}
            </span>
          )}
          <span className="disco-option-value">{text}</span>
          {field === 'model' &&
            (managed ? (
              <LockOutlined aria-hidden />
            ) : (
              <DownOutlined className="disco-option-chevron" aria-hidden />
            ))}
        </Button>
      </Popover>
    );
  };

  return (
    <fieldset
      className="disco-composer-options"
      ref={row}
      aria-label="本次对话设置"
      aria-busy={saving}
    >
      {trigger('model', label)}
      {Boolean(levels?.length || effort) && trigger('effort', depth)}
      {isCodex && trigger('speed', speeds[serviceTier])}
    </fieldset>
  );
}
