/**
 * ToolIcon Component
 *
 * Displays a tool/agent logo in a circle with black background
 */

import { theme } from 'antd';
import codexLogo from '../../assets/tools/codex.png';

const { useToken } = theme;

export interface ToolIconProps {
  /** Runtime or historical tool identifier. */
  tool: string;
  /** Size in pixels (default: 32) */
  size?: number;
  /** Additional CSS class */
  className?: string;
}

// This is an image plate, not a UI surface: the transparent logo artwork was
// authored against exact black and must not invert with the app theme. The
// biome-ignore lint/plugin/noHardcodedColorLiteral: exact brand-asset image plate
const DARK_LOGO_PLATE = '#000000';

export const ToolIcon: React.FC<ToolIconProps> = ({ tool, size = 32, className = '' }) => {
  const { token } = useToken();
  const logoSrc = tool === 'codex' ? codexLogo : undefined;
  const bg = DARK_LOGO_PLATE;

  if (!logoSrc) {
    // Render emoji fallback
    return (
      <div
        className={`tool-icon ${className}`}
        style={{
          width: size,
          height: size,
          borderRadius: '50%',
          background: bg,
          border: `1px solid ${token.colorBorder}`,
          boxSizing: 'border-box',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: size * 0.6,
          flexShrink: 0,
        }}
      >
        🤖
      </div>
    );
  }

  return (
    <div
      className={`tool-icon ${className}`}
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        background: bg,
        border: `1px solid ${token.colorBorder}`,
        boxSizing: 'border-box',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: size * 0.1,
        flexShrink: 0,
        overflow: 'hidden',
        lineHeight: 0,
      }}
    >
      <img
        src={logoSrc}
        alt={`${tool} logo`}
        style={{
          width: '100%',
          height: '100%',
          display: 'block',
          objectFit: 'contain',
          objectPosition: 'center',
          // The Codex raster's visible mark is fractionally left/up inside its
          // canvas. A sub-pixel optical correction keeps the ChatGPT knot
          // visually centred without altering any other provider artwork.
          transform: tool === 'codex' ? 'translate(0.85%, 0.75%)' : undefined,
        }}
      />
    </div>
  );
};
