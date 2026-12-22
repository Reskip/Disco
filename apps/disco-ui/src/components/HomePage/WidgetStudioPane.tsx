import {
  AppstoreOutlined,
  ArrowLeftOutlined,
  CloseOutlined,
  HistoryOutlined,
} from '@ant-design/icons';
import { HOME_ROW_PX, type HomeWidgetStudio, homeRows } from '@disco/core/types';
import { Alert, Button, ConfigProvider, Segmented, Spin, theme } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';

import { discoTheme, useOptionalTheme } from '../../contexts/ThemeContext';
import { PrivateCard } from './HomeCards';
import { newTile, request, source, type Workspace } from './homeLayout';
import type { HomePageProps } from './types';
import { useWidgetDesigns, WidgetDesigns } from './WidgetDesigns';
import { PreviewMode, type SceneFeedback } from './WidgetScene';
import { widgetThemeVariables } from './widgetPalette';

type Props = {
  client?: HomePageProps['client'];
  user: string;
  studio: NonNullable<HomePageProps['studio']>;
  workspace: Workspace;
  width: number;
  busy: boolean;
  error: string;
  publish: (next: Workspace) => void;
};
type Access = { revision: string; token?: string };
export function WidgetStudioPane({
  client,
  user,
  studio,
  workspace,
  width,
  busy,
  error,
  publish,
}: Props) {
  const { id, sid, status, authorize } = studio;
  const url = '/studio/' + encodeURIComponent(sid);
  const [head, setHead] = useState<HomeWidgetStudio>();
  const [past, setPast] = useState<HomeWidgetStudio>();
  const [problem, setProblem] = useState('');
  const [access, setAccess] = useState<Access>();
  const [warning, setWarning] = useState('');
  const [review, setReview] = useState<SceneFeedback & { version: string }>();
  const [historical, setHistorical] = useState(false);
  const area = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ w: 0, h: 0 });
  const app = useOptionalTheme();
  const [mode, setMode] = useState<'light' | 'dark'>(app?.isDark ? 'dark' : 'light');
  const custom = app?.themeMode === 'custom' ? app.getCurrentThemeConfig() : undefined;
  const config = useMemo(
    () => ({
      ...(mode === 'dark' && custom ? custom : discoTheme(mode)),
      inherit: false,
      cssVar: { key: 'widget-' + mode },
    }),
    [mode, custom]
  );
  const colors = theme.getDesignToken(config);
  const current = past ?? head;
  const revision = current?.revision ?? '';
  const card = current?.widget;
  const designs = useWidgetDesigns(card ? null : (client ?? null), sid);
  const comparing = !card && designs.length > 0;
  const [focus, setFocus] = useState<{ batch: string; value: string }>();
  const batch = designs.map((image) => image.ref).join(',');
  const selected = focus?.batch === batch ? focus.value : designs[0]?.ref;
  const canCompare = comparing && designs.length > 1 && designs.length <= 4;
  const autoNamed = useRef(false);
  useEffect(() => {
    if (!autoNamed.current && head?.widget?.name && head.widget.name !== '自定义显示') {
      autoNamed.current = true;
      studio.nameDraft?.(head.widget.name);
    }
  }, [head, studio.nameDraft]);
  const saved = workspace.widgets.find((w) => w.id === id);
  const placed = workspace.tiles.find((t) => t.id === id);
  const tile = placed ?? newTile(id);
  const maxWidth = width
    ? width - 4
    : Math.min(
        1104,
        Math.max(324, window.innerWidth - 292 - Math.min(76, window.innerWidth * 0.06) - 15)
      );
  const w = Math.round(((maxWidth + 12) * tile.width) / 12 - 12);
  const h = homeRows(tile) * HOME_ROW_PX;
  const scale = Math.min(1, bounds.w / w, bounds.h / h);
  const checking = status === 'running' || status === 'stopping';
  const version = revision + '-' + mode + '-' + w + '-' + h;
  const issue = !card
    ? 'pending'
    : !card.ui
      ? 'ready'
      : review?.version === version
        ? review.issue
        : 'pending';
  const controls = issue === 'pending' ? 0 : (review?.controls ?? 0);
  const plan = card?.plans.find((p) => p.key === current?.authorize && p.request);
  const waiting = !!plan && access?.revision !== revision;
  const changed =
    !!card &&
    (!saved ||
      !!current?.edit ||
      !!plan ||
      JSON.stringify(source(card)) !== JSON.stringify(source(saved)));
  const seen = useRef<string | undefined>(undefined);
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) =>
      setBounds({ w: entry.contentRect.width, h: entry.contentRect.height })
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let live = true,
      reading = false;
    const refresh = async () => {
      if (!live || reading || document.hidden) return;
      reading = true;
      try {
        const since = seen.current;
        const result = await request<HomeWidgetStudio>(
          user,
          url + (since !== undefined ? '?since=' + since : ''),
          undefined,
          'GET',
          AbortSignal.timeout(10000)
        );
        if (!live) return;
        if (result.id !== id) throw new Error('会话和控件不匹配');
        setProblem('');
        if (result.revision !== since) {
          seen.current = result.revision;
          setHead(result);
          setPast(undefined);
          setWarning('');
        }
      } catch (e) {
        if (live)
          setProblem(
            (e as Error).name === 'TimeoutError' ? '读取预览超时，正在重试' : (e as Error).message
          );
      } finally {
        reading = false;
      }
    };
    void refresh();
    const handle = window.setInterval(refresh, checking ? 1300 : 8000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      live = false;
      clearInterval(handle);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [user, id, url, checking]);
  useEffect(() => {
    if (!current || past) return;
    const receipt = {
      revision,
      mode,
      width: w,
      height: h,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
      issue,
      controls,
    };
    let live = true;
    let timer = 0;
    const report = async (retries: number) => {
      try {
        await request(user, url + '/display', receipt, 'POST', AbortSignal.timeout(4500));
      } catch {
        if (live && retries && issue !== 'pending') {
          timer = window.setTimeout(() => void report(retries - 1), 750);
        }
      }
    };
    void report(2);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [current, past, user, url, w, h, mode, revision, issue, controls]);
  useEffect(() => {
    if (!waiting || !plan?.request) return;
    authorize({
      url: plan.request.url,
      enter: (value) => {
        const cancel = /^(?:取消|跳过|不用了|稍后|cancel)[。！!]?$/iu.test(value);
        const token = value.replace(/^(?:bearer\s+|密钥[：: ]+)/iu, '').trim();
        if (!cancel && !/^[!-~]{1,4096}$/u.test(token)) {
          setWarning('请发送密钥，或回复“取消”');
          return false;
        }
        setWarning(cancel ? '已暂停这项更新' : '');
        setAccess({ revision, token: cancel ? undefined : token });
        return true;
      },
    });
    return () => authorize(undefined);
  }, [waiting, plan, authorize, revision]);
  const showPrevious = async () => {
    if (!current?.previous || historical) return;
    const target = seen.current;
    setHistorical(true);
    try {
      const prior = await request<HomeWidgetStudio>(user, url + '?version=' + current.previous);
      if (seen.current === target) setPast(prior);
    } catch (e) {
      setWarning((e as Error).message);
    } finally {
      setHistorical(false);
    }
  };
  const apply = () => {
    if (!card || !current || card.id !== id || waiting) return;
    const next = { ...card };
    let n = 1;
    while (
      workspace.widgets.some((w) => w.id !== id && w.name.toLowerCase() === next.name.toLowerCase())
    ) {
      const suffix = ' ' + ++n;
      next.name = card.name.slice(0, 48 - suffix.length).trimEnd() + suffix;
    }
    const credentials = { ...workspace.credentials };
    if (plan && access?.revision === revision) {
      if (access.token) credentials[id + ':' + plan.key] = access.token;
      else next.plans = next.plans.map((p) => (p === plan ? { ...p, paused: true } : p));
    }
    const updated = {
      ...workspace,
      studio:
        head?.revision && revision ? { sid, id, expected: head.revision, revision } : undefined,
      credentials,
      widgets: saved
        ? workspace.widgets.map((w) => (w.id === id ? next : w))
        : [...workspace.widgets, next],
    };
    if (current.edit && !next.source) {
      updated.imports = { ...workspace.imports, [next.dataset]: current.edit.data };
      updated.importBases = { ...workspace.importBases, [next.dataset]: current.edit.base };
    }
    publish(updated);
  };
  const message =
    problem ||
    error ||
    warning ||
    (waiting
      ? '在对话中授权 ' + plan?.request?.url
      : issue === 'overflow'
        ? '内容超出了控件边界'
        : issue === 'blank'
          ? '控件没有显示内容'
          : issue === 'error'
            ? '预览运行失败'
            : '');
  return (
    <>
      <header className="widget-studio-head">
        <strong>{comparing ? '方案示意' : '预览'}</strong>
        {canCompare && (
          <Segmented
            aria-label="查看方案"
            options={[
              { value: 'all', icon: <AppstoreOutlined aria-label="平铺方案" /> },
              ...designs.map((design, i) => ({
                label: String.fromCharCode(65 + i),
                value: design.ref,
              })),
            ]}
            value={selected}
            onChange={(value) => setFocus({ batch, value })}
          />
        )}
        {!comparing && (
          <Segmented
            aria-label="预览配色"
            options={[
              { label: '浅色', value: 'light' },
              { label: '深色', value: 'dark' },
            ]}
            value={mode}
            onChange={(value) => setMode(value as typeof mode)}
          />
        )}
        {!comparing && (
          <Button
            type="primary"
            loading={busy}
            disabled={
              busy ||
              checking ||
              !!problem ||
              waiting ||
              !changed ||
              issue !== 'ready' ||
              historical
            }
            onClick={apply}
          >
            {changed || !card ? '发布到控件库' : '已发布'}
          </Button>
        )}
        {studio.close && (
          <Button
            className="studio-close"
            type="text"
            aria-label="关闭预览"
            icon={<CloseOutlined />}
            onClick={studio.close}
          />
        )}
      </header>
      <div
        className={comparing ? 'widget-studio-canvas is-comparing' : 'widget-studio-canvas'}
        style={{ background: colors.colorBgLayout, color: colors.colorTextSecondary }}
        ref={area}
      >
        <ConfigProvider theme={config}>
          <PreviewMode.Provider value={mode}>
            {comparing ? (
              <WidgetDesigns images={designs} selected={canCompare ? selected : undefined} />
            ) : (
              <div className="widget-studio-box" style={{ width: w * scale, height: h * scale }}>
                <div
                  className="home-face"
                  style={{
                    ...widgetThemeVariables(colors),
                    width: w,
                    height: h,
                    transform: 'scale(' + scale + ')',
                    transformOrigin: 'top left',
                  }}
                >
                  {card ? (
                    <PrivateCard
                      key={revision}
                      card={card}
                      feedback={(f) =>
                        setReview((prev) =>
                          prev?.version === version &&
                          prev.issue === f.issue &&
                          prev.controls === f.controls
                            ? prev
                            : { ...f, version }
                        )
                      }
                    />
                  ) : (
                    <div
                      className="widget-studio-empty"
                      style={{ borderColor: colors.colorBorder }}
                    >
                      {!current && !problem ? (
                        <Spin />
                      ) : (
                        <>
                          <AppstoreOutlined />
                          等待生成预览
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
          </PreviewMode.Provider>
        </ConfigProvider>
      </div>
      {message && <Alert type="warning" title={message} />}
      {(current?.previous || past) && (
        <footer className="widget-studio-history">
          {current?.previous && (
            <Button
              type="text"
              icon={<ArrowLeftOutlined />}
              disabled={historical}
              onClick={showPrevious}
            >
              上一版
            </Button>
          )}
          {past && (
            <Button type="text" icon={<HistoryOutlined />} onClick={() => setPast(undefined)}>
              返回最新版
            </Button>
          )}
        </footer>
      )}
    </>
  );
}
