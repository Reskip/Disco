import {
  type AgenticToolName,
  CODEX_MODEL_METADATA,
  codexModelDisplayName,
  DEFAULT_CODEX_MODEL,
  type DiscoClient,
  type EffortLevel,
  getCodexCatalogSelectionError,
  getCodexReplacementModel,
} from '@disco-live/client';
import {
  AutoComplete,
  Button,
  Flex,
  type RefSelectProps,
  Select,
  Space,
  Typography,
  theme,
} from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocale } from '../../contexts/LocaleContext';
import { useCodexModels } from '../../hooks/useCodexModels';
import { curateModelOptions, getModelDisplayName, normalizeModelOption } from './modelDefaults';

export interface ModelConfig {
  mode: 'alias' | 'exact';
  model: string;
  advisorModel?: string;
  effort?: EffortLevel;
  provider?: string;
}

export interface ModelSelectorProps {
  value?: ModelConfig;
  onChange?: (config: ModelConfig) => void;
  agent?: AgenticToolName; // Kept as 'agent' for backwards compat in prop name
  agentic_tool?: AgenticToolName;
  client?: DiscoClient | null;
  catalogEnabled?: boolean;
  /** Render as a single compact dropdown suitable for popovers/toolbars. */
  compact?: boolean;
  /** Fit the compact picker to a touch toolbar without opening the keyboard. */
  mobile?: boolean;
  getPopupContainer?: (triggerNode: HTMLElement) => HTMLElement;
}

// Codex model options (derived from @disco/core metadata)
const CODEX_MODEL_OPTIONS = Object.entries(CODEX_MODEL_METADATA).map(([modelId, meta]) => ({
  id: modelId,
  label: meta.name,
  description: meta.description,
  availability: meta.availability,
}));

/**
 * Model Selector Component
 *
 * Presents the complete discovered, richly-labelled list of model aliases with
 * the default first, plus a "Pin a specific version…" affordance for exact
 * model IDs. Picking from the list maps to `mode: 'alias'`; a pinned/custom ID
 * maps to `mode: 'exact'`.
 */
export const ModelSelector: React.FC<ModelSelectorProps> = ({
  value,
  onChange,
  agent,
  agentic_tool,
  client,
  catalogEnabled = true,
  compact = false,
  mobile = false,
  getPopupContainer,
}) => {
  const { token } = theme.useToken();
  const { locale } = useLocale();
  const compactSelectRef = useRef<RefSelectProps>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [mobileMenuSize, setMobileMenuSize] = useState({ width: 320, height: 256 });
  const fitMobileMenu = useCallback(() => {
    const element = compactSelectRef.current?.nativeElement;
    if (!mobile || !element) return;
    const rect = element.getBoundingClientRect();
    const scale = element.offsetHeight ? rect.height / element.offsetHeight : 1;
    const viewport = window.visualViewport;
    const top = viewport?.offsetTop ?? 0;
    const height = viewport?.height ?? window.innerHeight;
    const available = Math.max(rect.top - top, top + height - rect.bottom);
    setMobileMenuSize({
      width: Math.min(
        320,
        Math.floor((viewport?.width ?? window.innerWidth) / scale - token.marginSM * 2)
      ),
      height: Math.max(
        44,
        Math.min(256, Math.floor((available - token.marginXS) / scale - token.paddingXS * 2))
      ),
    });
  }, [mobile, token.marginSM, token.marginXS, token.paddingXS]);
  useEffect(() => {
    if (!mobile || !menuOpen) return;
    fitMobileMenu();
    window.addEventListener('resize', fitMobileMenu);
    window.visualViewport?.addEventListener('resize', fitMobileMenu);
    return () => {
      window.removeEventListener('resize', fitMobileMenu);
      window.visualViewport?.removeEventListener('resize', fitMobileMenu);
    };
  }, [mobile, menuOpen, fitMobileMenu]);

  // Determine which model list to use based on agentic_tool (with backwards compat for agent prop)
  const effectiveTool = agentic_tool ?? agent ?? 'codex';
  const codex = useCodexModels(client, catalogEnabled);
  const rawModelList =
    codex.catalog.source === 'static'
      ? CODEX_MODEL_OPTIONS
      : codex.catalog.models.filter((model) => !model.hidden);
  // Pin mode reflects the stored config: an exact ID is an explicitly-pinned
  // version, anything else is a discovered alias selection.
  const [pinned, setPinned] = useState(value?.mode === 'exact');
  useEffect(() => {
    setPinned(value?.mode === 'exact');
  }, [value?.mode]);

  const fallbackModel = codex.catalog.default;
  const normalizedList = rawModelList.map(normalizeModelOption).map((model) => ({
    ...model,
    displayName: codexModelDisplayName(model.displayName),
    description: undefined as string | undefined,
  }));
  // A stored value remains visible, but the built-in catalog must not appear
  // briefly as a long selectable list before the first server read completes.
  const awaitingCodexCatalog =
    effectiveTool === 'codex' && Boolean(client) && catalogEnabled && !codex.resolved;
  const curated = curateModelOptions(effectiveTool, normalizedList, fallbackModel);
  const currentModel = value?.model || (awaitingCodexCatalog ? '' : fallbackModel);

  const selectAlias = (model: string) => {
    const option = codex.catalog.models.find((item) => item.id === model);
    const effort =
      value?.effort && option?.supportedReasoningEfforts?.includes(value.effort)
        ? value.effort
        : option?.defaultReasoningEffort;
    onChange?.({
      ...value,
      mode: 'alias',
      model,
      ...(effectiveTool === 'codex' && effort ? { effort } : {}),
    });
  };
  const codexError =
    effectiveTool === 'codex'
      ? getCodexCatalogSelectionError(
          codex.catalog,
          value ? { ...value, effort: undefined } : value
        )
      : undefined;
  const replacement = getCodexReplacementModel(codex.catalog, value?.model);
  const catalogNotice =
    effectiveTool === 'codex' &&
    codex.resolved &&
    (codexError ||
      (!codex.loading && codex.catalog.source !== 'dynamic' && client && catalogEnabled)) ? (
      <div role="status" style={{ whiteSpace: 'normal', fontSize: token.fontSizeSM }}>
        <Typography.Text type={codexError ? 'warning' : 'secondary'}>
          {codexError ?? '暂时无法更新模型列表，已保留原选择。'}
        </Typography.Text>
        {codexError && replacement && (
          <Button size="small" type="link" onClick={() => selectAlias(replacement.id)}>
            更换为 {replacement.displayName}
          </Button>
        )}
      </div>
    ) : null;
  const selectPinned = (model: string) => {
    onChange?.({ ...value, mode: 'exact', model });
  };
  const enablePin = () => {
    setPinned(true);
  };
  const disablePin = () => {
    setPinned(false);
    selectAlias(curated.some((m) => m.id === currentModel) ? currentModel : fallbackModel);
  };

  // Preserve the currently-selected alias even if it is absent from the latest
  // discovery result.
  const aliasOptions = (awaitingCodexCatalog ? [] : curated).map((m) => ({
    value: m.id,
    label: m.displayName,
    description: m.description,
    availability: m.availability,
    isDefault: m.id === fallbackModel,
    searchText:
      `${m.displayName} ${m.id} ${m.description ?? ''} ${m.availability ?? ''}`.toLowerCase(),
  }));
  if (
    !awaitingCodexCatalog &&
    !pinned &&
    currentModel &&
    !aliasOptions.some((o) => o.value === currentModel)
  ) {
    const norm = normalizedList.find((m) => m.id === currentModel);
    aliasOptions.unshift({
      value: currentModel,
      label: norm?.displayName ?? getModelDisplayName(effectiveTool, currentModel),
      description: norm?.description,
      availability: norm?.availability,
      isDefault: false,
      searchText: currentModel.toLowerCase(),
    });
  }

  const renderAliasOption = (optionValue: string) => {
    const data = aliasOptions.find((o) => o.value === optionValue);
    return (
      <Flex
        justify="space-between"
        align={mobile ? 'center' : 'start'}
        gap={12}
        style={{
          minWidth: mobile ? 0 : 300,
          minHeight: mobile ? 44 : undefined,
        }}
      >
        {/* whiteSpace:normal + flex:1/minWidth:0 lets descriptions wrap to
            multiple lines instead of antd's default option ellipsis. */}
        <div style={{ lineHeight: 1.3, whiteSpace: 'normal', flex: 1, minWidth: 0 }}>
          <div>{data?.label ?? optionValue}</div>
          {data?.description && (
            <Typography.Text
              type="secondary"
              style={{ fontSize: token.fontSizeSM, whiteSpace: 'normal' }}
            >
              {data.description}
            </Typography.Text>
          )}
        </div>
      </Flex>
    );
  };

  // Compact: single dropdown for toolbars/popovers. Rich rows, displayName label.
  if (compact) {
    const compactOptions = aliasOptions.map((o) => ({
      value: o.value,
      label: o.label,
      searchText: o.searchText,
    }));
    // Compact has no pin toggle, so an exact/pinned current value would be
    // absent from the discovered list — always surface the current selection.
    if (
      !awaitingCodexCatalog &&
      currentModel &&
      !compactOptions.some((o) => o.value === currentModel)
    ) {
      const norm = normalizedList.find((m) => m.id === currentModel);
      compactOptions.unshift({
        value: currentModel,
        label: norm?.displayName ?? getModelDisplayName(effectiveTool, currentModel),
        searchText: currentModel.toLowerCase(),
      });
    }
    const modelSelect = (
      <Select
        ref={compactSelectRef}
        aria-label="选择模型"
        value={currentModel || undefined}
        loading={awaitingCodexCatalog}
        notFoundContent={awaitingCodexCatalog ? '正在获取模型列表…' : undefined}
        onChange={selectAlias}
        size="middle"
        showSearch={!mobile}
        filterOption={(input, option) => (option?.searchText ?? '').includes(input.toLowerCase())}
        optionLabelProp="label"
        popupMatchSelectWidth={mobile ? mobileMenuSize.width : false}
        popupAlign={
          mobile
            ? { overflow: { adjustX: true, adjustY: true, shiftX: true, shiftY: true } }
            : undefined
        }
        listHeight={mobile ? mobileMenuSize.height : 256}
        onOpenChange={(open) => {
          if (open) fitMobileMenu();
          setMenuOpen(open);
        }}
        getPopupContainer={getPopupContainer}
        style={{ width: '100%', fontSize: token.fontSize }}
        options={compactOptions}
        optionRender={(option) => renderAliasOption(String(option.value))}
      />
    );

    return (
      <div style={{ width: '100%' }}>
        {modelSelect}
        {catalogNotice}
      </div>
    );
  }

  const pinOptions = normalizedList.map((m) => ({ value: m.id, label: m.displayName }));

  return (
    <Space orientation="vertical" style={{ width: '100%' }} size={8}>
      {!pinned ? (
        <Select
          showSearch
          value={currentModel || undefined}
          loading={awaitingCodexCatalog}
          notFoundContent={awaitingCodexCatalog ? '正在获取模型列表…' : undefined}
          onChange={selectAlias}
          optionLabelProp="label"
          filterOption={(input, option) => (option?.searchText ?? '').includes(input.toLowerCase())}
          style={{ width: '100%' }}
          options={aliasOptions}
          optionRender={(option) => renderAliasOption(String(option.value))}
        />
      ) : (
        <AutoComplete
          value={currentModel}
          onChange={selectPinned}
          options={pinOptions}
          filterOption={(input, option) =>
            `${option?.value ?? ''} ${option?.label ?? ''}`
              .toLowerCase()
              .includes(input.toLowerCase())
          }
          placeholder={
            locale === 'zh-CN' ? `例如 ${DEFAULT_CODEX_MODEL}` : `e.g., ${DEFAULT_CODEX_MODEL}`
          }
          style={{ width: '100%' }}
        />
      )}

      {catalogNotice}
      {!pinned ? (
        <Button
          type="link"
          size="small"
          onClick={enablePin}
          style={{ height: 'auto', padding: 0, fontSize: token.fontSizeSM }}
        >
          锁定具体版本…
        </Button>
      ) : (
        <Button
          type="link"
          size="small"
          onClick={disablePin}
          style={{ height: 'auto', padding: 0, fontSize: token.fontSizeSM }}
        >
          从模型列表选择
        </Button>
      )}
    </Space>
  );
};
