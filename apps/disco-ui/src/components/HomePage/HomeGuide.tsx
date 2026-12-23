import { BookOutlined, CloseOutlined, EditOutlined, RobotOutlined } from '@ant-design/icons';
import { HOME_GUIDE_VERSION } from '@disco/core/types';
import { Button, theme } from 'antd';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { request } from './homeLayout';

type Progress = { version: string; completed: boolean };
const steps = [
  {
    target: 'knowledge',
    icon: BookOutlined,
    title: '知识库正式上线',
    text: 'Disco 会自动提炼历史对话中有用的知识，整理成你的知识图谱。点开引用，还能回看当时的对话。',
  },
  {
    target: 'agents',
    icon: RobotOutlined,
    title: '智能体进化能力升级',
    text: '为工作、旅行等不同事务创建专属智能体。它会在交流中记住你的偏好和约定，自动整理记忆，调整做事方式。',
    mobile: '从左上角找到你的智能体。它会在交流中记住你的偏好和约定，自动整理记忆，调整做事方式。',
  },
  {
    target: 'edit',
    icon: EditOutlined,
    title: '自定义主页功能上线',
    text: '点「编辑主页」，就能创建自己的桌面看板。告诉 Disco 你想看什么，再按喜好拖动看板、调整大小。',
  },
];

// The home page stays mounted behind conversations. Read only on a visible home
// visit. Closing the tour is local to this login, completion follows the account.
export function HomeGuide({
  user,
  active,
  mobile,
}: {
  user: string;
  active: boolean;
  mobile: boolean;
}) {
  const [step, setStep] = useState<number | 'pending' | 'closed'>('pending');
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const spot = useRef<HTMLDivElement>(null);
  const title = useId();
  const { token } = theme.useToken();
  const index = active && typeof step === 'number' ? step : -1;
  const info = steps[index];
  const targetName = mobile && info?.target === 'agents' ? 'navigation' : info?.target;

  useEffect(() => {
    if (!user || !active || step !== 'pending') return;
    const controller = new AbortController();
    const read = async () => {
      if (document.hidden) return;
      try {
        const result = await request<Progress>(user, '/guide', undefined, 'GET', controller.signal);
        if (!controller.signal.aborted && result.version === HOME_GUIDE_VERSION) {
          setStep(result.completed ? 'closed' : 0);
        }
      } catch {
        // An unavailable guide must never block the dashboard or mark it read.
      }
    };
    void read();
    document.addEventListener('visibilitychange', read);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', read);
    };
  }, [active, user, step]);

  const open = !!info;
  useLayoutEffect(() => {
    const el = dialog.current;
    if (!open || !el) return;
    el.showModal();
    el.focus({ preventScroll: true });
    return () => el.close();
  }, [open]);

  useLayoutEffect(() => {
    const el = dialog.current;
    const panel = card.current;
    const ring = spot.current;
    if (!el || !panel || !ring || !targetName) return;
    const target = document.querySelector<HTMLElement>('[data-home-guide="' + targetName + '"]');
    if (!target) {
      setStep('closed');
      return;
    }
    const scroller = target.closest('.home-scroll');
    // Scroll the board, never activate the highlighted control.
    const align = () => {
      if (scroller) scroller.scrollTop = targetName === 'edit' ? scroller.scrollHeight : 0;
      const rect = target.getBoundingClientRect();
      const area = el.getBoundingClientRect();
      const scale = area.width / el.clientWidth || 1;
      const x = (rect.left - area.left) / scale;
      const y = (rect.top - area.top) / scale;
      const w = rect.width / scale;
      const h = rect.height / scale;
      const center = x + w / 2;
      const above = y > el.clientHeight - y - h;
      const left = Math.max(
        12,
        Math.min(center - panel.offsetWidth / 2, el.clientWidth - panel.offsetWidth - 12)
      );
      Object.assign(ring.style, {
        left: x - 3 + 'px',
        top: y - 3 + 'px',
        width: w + 6 + 'px',
        height: h + 6 + 'px',
      });
      panel.dataset.above = String(above);
      panel.style.left = left + 'px';
      panel.style.setProperty('--guide-tip', center - left + 'px');
      panel.style.setProperty(
        '--guide-height',
        Math.max(0, (above ? y : el.clientHeight - y - h) - 30) + 'px'
      );
      panel.style.top = (above ? y - panel.offsetHeight - 17 : y + h + 17) + 'px';
    };
    align();
    const observer = new ResizeObserver(align);
    for (const node of [el, panel, target, scroller?.firstElementChild])
      if (node) observer.observe(node);
    window.addEventListener('resize', align);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', align);
    };
  }, [targetName]);

  async function finish() {
    setSaving(true);
    try {
      const result = await request<Progress>(user, '/guide/complete', {
        version: HOME_GUIDE_VERSION,
      });
      if (result.version !== HOME_GUIDE_VERSION || !result.completed) throw new Error();
      setStep('closed');
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  }
  if (!info) return null;
  const last = index === steps.length - 1;
  const Icon = info.icon;
  return (
    <dialog
      ref={dialog}
      className="home-guide"
      aria-labelledby={title}
      aria-describedby={title + '-body'}
      onCancel={() => setStep('closed')}
      style={{ color: token.colorText }}
    >
      <div ref={spot} className="home-guide-spot" aria-hidden="true" />
      <div ref={card} className="home-guide-card">
        <div className="home-guide-panel">
          <div className="home-guide-title">
            <Icon aria-hidden style={{ color: token.colorPrimary }} />
            <strong id={title} aria-live="polite">
              {info.title}
            </strong>
            <Button
              type="text"
              aria-label="关闭引导"
              icon={<CloseOutlined />}
              onClick={() => setStep('closed')}
            />
          </div>
          <p id={title + '-body'} aria-live="polite">
            {mobile && info.mobile ? info.mobile : info.text}
          </p>
          {failed && last && <p role="alert">未能保存阅读进度，请重试。</p>}
          <div className="home-guide-actions">
            <span>
              {index + 1} / {steps.length}
            </span>
            {index > 0 && (
              <Button type="text" disabled={saving} onClick={() => setStep(index - 1)}>
                上一步
              </Button>
            )}
            <Button
              type="primary"
              loading={saving}
              onClick={() => (last ? void finish() : setStep(index + 1))}
            >
              {last ? (failed ? '重试' : '知道了') : '下一步'}
            </Button>
          </div>
        </div>
      </div>
    </dialog>
  );
}
