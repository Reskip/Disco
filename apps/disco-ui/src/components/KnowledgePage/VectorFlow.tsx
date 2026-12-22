import type { KnowledgeEdition } from '@disco/core/types';
import { theme } from 'antd';

type Formula = KnowledgeEdition['paragraphs'][number]['calculation'];

// Infer only the simple, unambiguous streaming-add model. The verified
// calculation and the paragraph must agree on byte count and operation.
export function vectorBytes(body: string, formula: Formula) {
  if (!formula || !/^FLOPs?\s*\/\s*(?:Bytes?|B)$/i.test(formula.unit.trim())) return;
  const format = /\bFP(16|32|64)\b/iu.exec(body);
  if (!format || !/向量(?:加法|相加)/u.test(body) || !/写(?:入|回)/u.test(body)) return;
  const bytes = Number(format[1]) / 8;
  const simple = formula.expression.replace(/\s/g, '').replaceAll('÷', '/');
  if (
    (simple === '1/(' + [bytes, bytes, bytes].join('+') + ')' || simple === '1/' + bytes * 3) &&
    formula.value === 1 / (bytes * 3)
  )
    return bytes;
}

export function VectorFlow({ bytes }: { bytes: number }) {
  const { token: t } = theme.useToken();
  const label = '向量加法读取两个输入，写回一个结果，共传输 ' + bytes * 3 + ' 字节';
  return (
    <figure
      aria-label={label}
      style={{
        margin: '16px 0 8px',
        padding: '12px 4px',
        color: t.colorText,
        background: t.colorFillQuaternary,
        borderRadius: t.borderRadiusLG,
      }}
    >
      <svg
        role="img"
        aria-label={label}
        viewBox="0 0 380 123"
        textAnchor="middle"
        style={{ width: '100%', maxWidth: 550, display: 'block', margin: '0 auto' }}
      >
        <g fill="none" stroke={t.colorTextSecondary} strokeWidth="1.5" strokeLinecap="round">
          <path d="M96 31 H121 Q131 31 138 40 L151 55 M96 92 H121 Q131 92 138 83 L151 68 M206 61 H272" />
          <path d="M144 53 L151 55 150 48 M144 70 L151 68 150 75 M266 56 L272 61 266 66" />
        </g>
        {['Aᵢ', 'Bᵢ', 'Cᵢ'].map((name, i) => (
          <g key={name} transform={'translate(' + (i === 2 ? 279 : 6) + ',' + [6, 67, 36][i] + ')'}>
            <rect
              width="88"
              height="50"
              rx="7"
              fill={i === 2 ? t.colorPrimaryBg : t.colorFillSecondary}
            />
            <text
              x="44"
              y="20"
              fontSize="16"
              fontWeight="600"
              fill={i === 2 ? t.colorPrimaryText : t.colorText}
            >
              {name}
            </text>
            <text x="44" y="39" fontSize="13" fill={t.colorTextSecondary}>
              {i === 2 ? '写回' : '读取'} {bytes} B
            </text>
          </g>
        ))}
        <circle cx="179" cy="61" r="23" fill={t.colorPrimaryBg} stroke={t.colorPrimary} />
        <path d="M169 61H189M179 51V71" stroke={t.colorPrimaryText} strokeWidth="2.5" />
        <text x="179" y="107" fontSize="13" fill={t.colorTextSecondary}>
          1 FLOP
        </text>
      </svg>
      <figcaption style={{ textAlign: 'center', color: t.colorTextSecondary, paddingBlock: 4 }}>
        读入 {bytes * 2} B ＋ 写回 {bytes} B ＝ {bytes * 3} B
      </figcaption>
    </figure>
  );
}
