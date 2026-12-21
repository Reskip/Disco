import type { ReactNode } from 'react';
import { BrandMark } from '../BrandMark';
import './WorkspaceSidebar.css';

type Props = {
  mobile: boolean;
  onGoHome?: () => void;
  children?: ReactNode;
};

// Both sidebars reserve the same row. In the encyclopedia the whole row goes home.
export function WorkspaceBrandRow({ mobile, onGoHome, children }: Props) {
  return (
    <div className="disco-workspace-brand-row">
      <button
        type="button"
        className="disco-workspace-brand-home"
        aria-label={children ? '返回首页' : '返回 Disco 首页'}
        onClick={() => onGoHome?.()}
      >
        <BrandMark size={mobile ? 40 : 60} />
        <span className="disco-workspace-wordmark">Disco</span>
        {!children && (
          <svg
            aria-hidden="true"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M22 5v4a3 3 0 0 1-3 3H2m5-5-5 5 5 5" />
          </svg>
        )}
      </button>
      {children}
    </div>
  );
}
