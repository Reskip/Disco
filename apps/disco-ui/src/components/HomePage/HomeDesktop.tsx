import {
  AppstoreOutlined,
  BarChartOutlined,
  CheckOutlined,
  ClockCircleOutlined,
  CloseOutlined,
  DeleteOutlined,
  EditOutlined,
  HolderOutlined,
  LineChartOutlined,
  MessageOutlined,
  MinusOutlined,
  MoreOutlined,
  PlusOutlined,
  RedoOutlined,
  SearchOutlined,
  UndoOutlined,
} from '@ant-design/icons';
import {
  defaultHomeTiles,
  HOME_ROW_PX,
  HOME_WIDGETS,
  type HomeTile,
  homeRows,
  homeWidths,
} from '@disco/core/types';
import {
  Alert,
  Button,
  Drawer,
  Dropdown,
  Input,
  Layout,
  Modal,
  Segmented,
  Spin,
  Typography,
  theme,
} from 'antd';
import {
  type CSSProperties,
  type PointerEvent as Pointer,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import { WorkspaceBrandRow } from '../WorkspaceShell/WorkspaceBrandRow';
import { ExtraCard, PrivateCard } from './HomeCards';
import { HomeGuide } from './HomeGuide';
import { HomeTokenUsageCard } from './HomeTokenUsageCard';
import {
  blankCard,
  builtin,
  CREATE_WIDGET_TITLE,
  HOME_GAP,
  place,
  resize,
  tileGrid,
  tileName,
  type Workspace,
  withoutTile,
  workspace,
} from './homeLayout';
import type { HomePageProps } from './types';
import { useDesktopWorkspace } from './useDesktopWorkspace';
import { ChatRebuildNotice, WidgetPlanSummary, WidgetSettings } from './WidgetAssistant';
import { WidgetStudioPane } from './WidgetStudioPane';
import './HomeDesktop.css';

const newId = 'add-custom';
const custom = (d: Workspace, id: string) => d.widgets.find((w) => w.id === id);
const icons: Record<string, ReactNode> = {
  history: <AppstoreOutlined />,
  quota: <ClockCircleOutlined />,
  activity: <LineChartOutlined />,
  recent: <MessageOutlined />,
  next: <ClockCircleOutlined />,
};
function rollbackCard(d: Workspace, id: string) {
  const widgets = d.widgets.filter((w) => w.id !== id);
  const credentials = Object.fromEntries(
    Object.entries(d.credentials).filter(([key]) => !key.startsWith(id + ':'))
  );
  const imports = Object.fromEntries(
    Object.entries(d.imports).filter(([key]) => widgets.some((w) => !w.source && w.dataset === key))
  );
  const { [id]: _, ...awaiting } = d.awaiting;
  const importBases = Object.fromEntries(
    Object.entries(d.importBases).filter(([key]) => Object.hasOwn(imports, key))
  );
  return {
    ...d,
    tiles: withoutTile(d.tiles, id),
    widgets,
    credentials,
    imports,
    importBases,
    awaiting,
  };
}
export function HomeDesktopView({
  page,
  creatingAgent,
  children,
  footer,
}: {
  page: HomePageProps;
  creatingAgent?: boolean;
  children: ReactNode;
  footer: ReactNode;
}) {
  const {
    client,
    connected,
    editingHome: editing,
    mobileMinimal: mobile,
    onEditHome,
    shelfHost,
  } = page;
  const user = page.currentUser?.user_id ?? '';
  const { token } = theme.useToken();
  const [modal, contextHolder] = Modal.useModal();
  const actualWidth = useRef(0);
  const [drawer, setDrawer] = useState(false);
  const [manage, setManage] = useState<string>();

  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('全部');

  const {
    d,
    saved,
    ready,
    selected,
    setSelected,
    busy,
    setBusy,
    problem,
    setProblem,
    editingReady,
    dirty,
    change,
    travel,
    canUndo,
    canRedo,
    clear: clearDraft,
    drag,
    persist,
    refresh,
  } = useDesktopWorkspace(page, add);
  const managed = manage && custom(d, manage);
  const label = (id: string) => tileName(id, d.widgets);

  function clearShelf() {
    setDrawer(false);
    setManage(undefined);
    setSearch('');
    setCategory('全部');
  }
  function clear() {
    clearDraft();
    clearShelf();
  }
  function cancel() {
    if (busy) return;
    const exit = () => {
      clear();
      onEditHome?.(false);
    };
    if (dirty)
      modal.confirm({
        title: '放弃本次主页修改？',
        okText: '放弃修改',
        cancelText: '继续编辑',
        onOk: exit,
      });
    else exit();
  }
  function reset() {
    modal.confirm({
      title: '恢复默认布局？',
      content: '保留个人控件和数据，保存后暂停移出主页的控件计划。',
      okText: '恢复',
      cancelText: '取消',
      onOk: () => {
        const next = d.widgets.filter((w) => !w.render).reduce((v, w) => rollbackCard(v, w.id), d);
        change({ ...next, tiles: defaultHomeTiles() });
        pick('');
      },
    });
  }
  function pick(id: string, locate = false) {
    setSelected(id);
    setDrawer(false);
    if (locate)
      requestAnimationFrame(() =>
        drag.grid.current
          ?.querySelector<HTMLElement>('[data-tile="' + id + '"]')
          ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
      );
  }
  async function editCard(id: string, title = label(id), fresh = false) {
    if (!editingReady || !page.openStudio) return;
    setBusy(true);
    setSelected(id);
    setDrawer(false);
    setProblem('');
    actualWidth.current = drag.grid.current?.clientWidth ?? 0;
    try {
      await page.openStudio(id, title, fresh);
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function remove(id: string) {
    const next =
      custom(d, id)?.render === ''
        ? rollbackCard(d, id)
        : { ...d, tiles: withoutTile(d.tiles, id) };
    change(next);
    pick('');
  }
  function add(id: string, tiles?: HomeTile[]) {
    if (!editingReady) return;
    if (id === newId) {
      if (mobile) return;
      const w = blankCard(d.widgets);
      void editCard(w.id, w.name, true);
    } else {
      if (tiles || !d.tiles.some((t) => t.id === id))
        change({ ...d, tiles: tiles ?? place(d.tiles, id, d.tiles.length) });
      pick(id, !tiles);
    }
  }

  useEffect(() => {
    if (!editing || !shelfHost || !selected || category !== '我的') return;
    shelfHost
      .querySelector<HTMLElement>('[data-library-id="' + selected + '"]')
      ?.scrollIntoView?.({ block: 'nearest' });
  }, [editing, category, shelfHost, selected]);
  useEffect(() => {
    if (editing) drag.grid.current?.closest('.ant-layout-content')?.scrollTo?.({ top: 0 });
  }, [editing, drag.grid]);
  function moveTile(id: string, delta: number) {
    const at = d.tiles.findIndex((t) => t.id === id) + delta;
    if (!d.tiles[at]) return;
    change({ ...d, tiles: place(d.tiles, id, at) });
    pick(id, true);
  }
  function save(draftToSave?: Workspace) {
    const layout = draftToSave ?? d;
    if (draftToSave ? !ready || busy : !dirty || !editingReady) return;
    const blank = layout.widgets.find((w) => !w.render.trim());
    if (blank) {
      editCard(blank.id);
      setProblem('请完成空白控件或将它移出主页');
      return;
    }
    const waiting = layout.widgets.find((w) =>
      w.plans.some((p) => p.request && p.key === layout.awaiting[w.id])
    );
    if (waiting) {
      editCard(waiting.id);
      setProblem('请在控件对话中完成授权，或回复“取消”暂停这项更新');
      return;
    }
    const submit = async () => {
      const id = draftToSave && page.studio?.id;
      if (!(await persist(layout, id))) return;
      clearShelf();
      if (id) {
        setCategory('我的');
        setDrawer(!!mobile);
        page.onPublished?.();
      } else onEditHome?.(false);
    };
    const before = workspace(saved);
    const effects = layout.widgets.flatMap((w) => {
      const old = custom(before, w.id);
      if (!layout.tiles.some((t) => t.id === w.id)) return [];
      if (
        old &&
        JSON.stringify([w.run, w.dataset, w.plans]) ===
          JSON.stringify([old.run, old.dataset, old.plans]) &&
        before.tiles.some((t) => t.id === w.id) &&
        !Object.keys(layout.credentials).some((k) => k.startsWith(w.id + ':'))
      )
        return [];
      return w.plans.map((plan) => (
        <WidgetPlanSummary key={w.id + plan.key} card={w} plan={plan} />
      ));
    });
    const imports = layout.widgets
      .filter((w) => !w.source && Object.hasOwn(layout.imports, w.dataset))
      .map((w) => w.name);
    if (effects.length || imports.length)
      modal.confirm({
        title: '确认保存控件',
        centered: true,
        content: (
          <div
            style={{
              display: 'grid',
              gap: token.margin,
              maxHeight: '55dvh',
              overflowY: 'auto',
              overflowWrap: 'anywhere',
            }}
          >
            {effects}
            {imports.length > 0 && <div>保存记录 · {imports.join('、')}</div>}
          </div>
        ),
        okText: '确认保存',
        cancelText: '继续编辑',
        onOk: () => {
          void submit();
        },
      });
    else void submit();
  }
  useEffect(() => {
    if (!editing) return;
    const key = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        (e.target as Element)?.closest?.(
          'input,textarea,[contenteditable=true],.ant-modal,.ant-drawer'
        ) ||
        document.querySelector('.ant-modal-wrap:not([style*="display: none"])') ||
        busy
      )
        return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        travel(e.shiftKey ? 'redo' : 'undo');
      }
      if (e.key === 'Escape') {
        if (drawer) setDrawer(false);
        else if (selected) pick('');
        else cancel();
      }
    };
    const beforeUnload = (e: BeforeUnloadEvent) => {
      if (dirty) e.preventDefault();
    };
    window.addEventListener('keydown', key);
    window.addEventListener('beforeunload', beforeUnload);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('beforeunload', beforeUnload);
    };
  });

  function fromShelf(e: Pointer, id: string) {
    if (!editingReady || mobile) return;
    drag.start(e, id, 'shelf');
  }
  function shelfRow(id: string, added: boolean) {
    return (
      <div
        key={id}
        data-library-id={id}
        className={'home-library-row' + (selected === id ? ' chosen' : '')}
      >
        <Button
          type="text"
          disabled={!editingReady}
          aria-label={(added ? '定位' : '添加') + label(id)}
          onPointerDown={(e) => {
            if (!added) fromShelf(e, id);
          }}
          onClick={() => add(id)}
        >
          {icons[id] ?? (builtin(id) ? <BarChartOutlined /> : <AppstoreOutlined />)}
          <Typography.Text ellipsis>{label(id)}</Typography.Text>
          {added ? <CheckOutlined /> : <PlusOutlined />}
        </Button>
        {!builtin(id) && (
          <Dropdown
            trigger={['click']}
            menu={{
              items: [
                { key: 'edit', label: '编辑控件', icon: <EditOutlined /> },
                { key: 'rename', label: '重命名', icon: <EditOutlined /> },
                { key: 'delete', label: '删除控件', danger: true, icon: <DeleteOutlined /> },
              ],
              onClick: ({ key }) => {
                if (key === 'rename') {
                  setManage(id);
                  return;
                }
                if (key === 'edit') {
                  void editCard(id);
                  return;
                }
                modal.confirm({
                  title: '删除“' + label(id) + '”？',
                  content: '保存后注销控件计划，保留个人数据和用量记录。',
                  okText: '删除',
                  cancelText: '取消',
                  okButtonProps: { danger: true },
                  onOk: () => {
                    change(rollbackCard(d, id));
                    if (selected === id) pick('');
                  },
                });
              },
            }}
          >
            <Button
              type="text"
              disabled={!editingReady}
              icon={<MoreOutlined />}
              aria-label={label(id) + '更多操作'}
            />
          </Dropdown>
        )}
      </div>
    );
  }
  const all = [...Object.keys(HOME_WIDGETS), ...d.widgets.map((w) => w.id)].filter(
    (id) =>
      (category === '全部' || (category === '官方') === builtin(id)) &&
      label(id).toLowerCase().includes(search.trim().toLowerCase())
  );
  const shown = new Set(d.tiles.map((t) => t.id));
  const shelf = editing && (
    <aside className="home-shelf" aria-label="控件库" style={{ background: token.colorBgLayout }}>
      {!mobile && (
        <div className="disco-workspace-sidebar-header">
          <WorkspaceBrandRow mobile={false} onGoHome={cancel} />
        </div>
      )}
      <div className="home-shelf-title">
        <strong>控件库</strong>
        {mobile && (
          <Button
            type="text"
            aria-label="收起"
            icon={<CloseOutlined />}
            onClick={() => setDrawer(false)}
          />
        )}
      </div>
      <Input
        prefix={<SearchOutlined />}
        allowClear
        placeholder="搜索控件"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
      />
      <Segmented
        block
        value={category}
        options={['全部', '官方', '我的']}
        onChange={(v) => setCategory(String(v))}
      />
      {!mobile && (
        <Button
          className="home-add"
          icon={<PlusOutlined />}
          disabled={!editingReady}
          onClick={() => add(newId)}
        >
          {CREATE_WIDGET_TITLE}
        </Button>
      )}
      <div className="home-library">
        {all.filter((id) => !shown.has(id)).map((id) => shelfRow(id, false))}
        {all.some((id) => shown.has(id)) && <div className="home-onboard">已在主页</div>}
        {d.tiles.filter((t) => all.includes(t.id)).map((t) => shelfRow(t.id, true))}
        {!all.length && (
          <Typography.Text type="secondary">
            {search ? '没有匹配的控件' : '暂无个人控件'}
          </Typography.Text>
        )}
      </div>
      <Button type="text" icon={<UndoOutlined />} disabled={!editingReady} onClick={reset}>
        恢复默认布局
      </Button>
    </aside>
  );
  const header = (
    <div className="home-tools">
      <div>
        {mobile && (
          <Button
            type="text"
            icon={<AppstoreOutlined />}
            aria-label="控件管理"
            disabled={busy}
            onClick={() => {
              setDrawer(true);
            }}
          />
        )}
        <strong>编辑主页</strong>
        {!ready && !problem && <Spin size="small" />}
        <Button
          type="text"
          aria-label="撤销"
          icon={<UndoOutlined />}
          disabled={!editingReady || !canUndo}
          onClick={() => travel('undo')}
        />
        <Button
          type="text"
          aria-label="重做"
          icon={<RedoOutlined />}
          disabled={!editingReady || !canRedo}
          onClick={() => travel('redo')}
        />
      </div>
      <div>
        <Button disabled={busy} onClick={cancel}>
          取消
        </Button>
        <Button type="primary" disabled={!dirty || !editingReady} onClick={() => save()}>
          保存
        </Button>
      </div>
    </div>
  );
  function board(widgets: Record<string, ReactNode>) {
    const layout = tileGrid(drag.projected);
    const content = (id: string) =>
      builtin(id) ? (
        (widgets[id] ?? <ExtraCard id={id} page={page} />)
      ) : custom(d, id)?.rebuild ? (
        <ChatRebuildNotice card={custom(d, id)!} user={user} done={() => refresh()} />
      ) : (
        <PrivateCard card={custom(d, id)} />
      );
    return (
      <>
        <div
          ref={drag.grid}
          style={{ '--home-tracks': layout.tracks || undefined, gap: HOME_GAP } as CSSProperties}
          aria-busy={editing && !editingReady && !problem}
          className={'home-tiles' + (editing ? ' editing' : '') + (mobile ? ' phone' : '')}
          onPointerDown={(e) => {
            if (editingReady && e.target === e.currentTarget) pick('');
          }}
        >
          {drag.projected.map((item, index) => {
            const { id } = item;
            const slot = drag.preview?.id === id;
            const floating = slot && !drag.preview?.resize;
            const chosen = editing && selected === id;
            return (
              <div
                className={'home-tile' + (chosen ? ' selected' : '')}
                data-tile={id}
                key={id}
                data-slot={slot ? (drag.preview?.resize ? 'resize' : 'move') : undefined}
                style={
                  {
                    '--home-tile-start': layout.cells[index].column,
                    '--home-tile-row': layout.cells[index].row,
                    '--home-tile-cols': item.width,
                    '--home-tile-height': homeRows(item) * HOME_ROW_PX + 'px',
                  } as CSSProperties
                }
              >
                <div
                  className={floating ? 'home-face home-ghost' : 'home-face'}
                  ref={floating ? drag.ghost : undefined}
                  aria-hidden={floating || undefined}
                  inert={!!editing}
                >
                  {content(id)}
                </div>
                {editing && (
                  <div className="home-edit-layer">
                    <button
                      type="button"
                      className="home-handle"
                      disabled={!editingReady}
                      aria-label={'选择' + label(id)}
                      onPointerDown={editingReady ? (e) => drag.start(e, id, 'card') : undefined}
                      onClick={() => pick(chosen ? '' : id)}
                      aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
                      onKeyDown={(e) => {
                        if (
                          !editingReady ||
                          !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)
                        )
                          return;
                        e.preventDefault();
                        moveTile(id, e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1);
                      }}
                    >
                      <span data-grip="">
                        <HolderOutlined />
                      </span>
                    </button>
                    <button
                      type="button"
                      className="home-remove"
                      disabled={!editingReady}
                      aria-label={'从主页移除' + label(id)}
                      title="从主页移除"
                      onClick={() => remove(id)}
                    >
                      <MinusOutlined aria-hidden />
                    </button>
                    <button
                      type="button"
                      className="home-resize"
                      disabled={!editingReady}
                      aria-label={'调整' + label(id) + '大小'}
                      onKeyDown={(e) => {
                        if (!editingReady) return;
                        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key))
                          return;
                        e.preventDefault();
                        const x = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
                        const y = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
                        const steps = homeWidths(id);
                        const stacked =
                          mobile ||
                          (drag.grid.current &&
                            getComputedStyle(drag.grid.current)
                              .getPropertyValue('--home-stacked')
                              .trim() === '1');
                        const width = stacked
                          ? item.width
                          : (steps[steps.indexOf(item.width) + x] ?? item.width);
                        change({ ...d, tiles: resize(d.tiles, id, width, homeRows(item) + y) });
                        setSelected(id);
                      }}
                      data-grip=""
                      onPointerDown={editingReady ? (e) => drag.start(e, id, 'resize') : undefined}
                    />
                  </div>
                )}
              </div>
            );
          })}
          {!drag.projected.length && (
            <div className="home-empty">
              <AppstoreOutlined />
              <strong>主页暂时没有控件</strong>
              <Button
                type="primary"
                icon={<PlusOutlined />}
                onClick={() => {
                  if (!editing) onEditHome?.(true);
                  else if (mobile) setDrawer(true);
                  else shelfHost?.querySelector('input')?.focus();
                }}
              >
                添加控件
              </Button>
            </div>
          )}
        </div>
      </>
    );
  }
  return (
    <>
      {contextHolder}
      {page.studio &&
        createPortal(
          <WidgetStudioPane
            client={client}
            key={page.studio.sid}
            studio={page.studio}
            user={user}
            workspace={workspace(saved)}
            width={actualWidth.current}
            busy={busy || !ready}
            error={problem}
            publish={save}
          />,
          page.studio.host
        )}
      {managed && manage && (
        <WidgetSettings
          user={user}
          card={managed}
          draft={d}
          close={() => setManage(undefined)}
          onChange={change}
        />
      )}
      {editing && <div className="home-tools-bar">{header}</div>}
      <Layout.Content className="home-scroll">
        <div className="disco-home-content">
          {!editing && children}
          {editing && problem && (
            <Alert
              title={problem}
              type="error"
              action={
                <Button
                  onClick={() => {
                    const reload = () => {
                      clear();
                      refresh(true);
                    };
                    if (dirty)
                      modal.confirm({
                        title: '放弃草稿并重新加载？',
                        okText: '重新加载',
                        cancelText: '保留草稿',
                        onOk: reload,
                      });
                    else reload();
                  }}
                >
                  重新加载
                </Button>
              }
            />
          )}
          {editing && !mobile && shelfHost && createPortal(shelf, shelfHost)}
          {editing && mobile && (
            <Drawer
              open={drawer}
              placement="left"
              autoFocus={false}
              size="min(90vw,360px)"
              closable={false}
              onClose={() => {
                if (!busy) setDrawer(false);
              }}
              styles={{ body: { padding: 0 } }}
            >
              {shelf}
            </Drawer>
          )}
          <HomeTokenUsageCard
            client={client}
            connected={connected}
            visibleTiles={d.tiles.map((tile) => tile.id)}
            currentUserId={user}
            renderWidgets={board}
          />
          {!editing && mobile && (
            <Button
              type="text"
              icon={<AppstoreOutlined />}
              data-home-guide="edit"
              onClick={() => onEditHome?.(true)}
              style={{ alignSelf: 'center', marginTop: 22, color: token.colorTextSecondary }}
            >
              编辑主页
            </Button>
          )}
          {footer}
        </div>
      </Layout.Content>
      <HomeGuide
        key={user}
        user={user}
        mobile={!!mobile}
        active={!!(page.guideAvailable && ready && connected && !editing && !creatingAgent)}
      />
    </>
  );
}
