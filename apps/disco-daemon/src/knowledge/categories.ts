import type { KnowledgeEdition, KnowledgeEntry } from '@disco/core/types';

type Path = Pick<KnowledgeEdition, 'domain' | 'section' | 'path'>;

// These are navigation paths, never identifiers. Do not rewrite the domain
// of a stored edition: old source IDs and deletion markers depend on it.
const normalize = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, '').toLowerCase();
const branches = new Map<string, Path>();
function branch(domain: string, section: string, ...names: string[]) {
  for (const name of [section, ...names]) branches.set(normalize(name), { domain, section });
}
const cs = '计算机科学';
branch('电子工程', 'PCB 设计', 'PCB设计', '印制电路板设计');
branch('数学', '组合数学', '组合计数', '集合与计数');
branch('数学', '统计学', '数理统计学', '统计科学');
branch(
  cs,
  '计算机图形学',
  '图形学',
  '三维图形学',
  '三维建模',
  '3D建模',
  '计算机图形',
  '图形渲染',
  '计算机图形与渲染'
);
branch(cs, '计算机网络', '网络通信', '网络技术', '计算机通信', '网络工程', '网络与通信');
branch(cs, '计算机硬件', '硬件', '计算机体系结构', '计算机组成', '计算机架构');
branch(
  cs,
  '人工智能',
  '机器学习',
  '深度学习',
  '大语言模型',
  '生成式人工智能',
  '自然语言处理',
  'AI',
  'LLM',
  '大模型',
  '智能体',
  '人工智能应用'
);
branch(cs, '软件工程', '软件开发', '软件架构', '程序开发', '软件测试', '软件部署', '开发运维');
branch(
  cs,
  '人机交互',
  '界面设计',
  '交互设计',
  '用户体验',
  '用户界面设计',
  '用户界面',
  'UI设计',
  'UX设计',
  '人机交互设计'
);
branch(cs, '数据可视化', '信息可视化', '可视化设计');
branch(cs, '数字图像处理', '图像处理', '数字图像', '数字图像处理技术', '图像生成');
branch(cs, '性能分析', '性能优化', '计算机性能', '性能测试', '性能工程', '计算机性能分析');
branch(cs, '操作系统', '系统管理', '文件系统', '容器与文件系统', '操作系统与文件系统');
branch(cs, '网络安全', '计算机安全', '信息安全');
branch(cs, '数据管理', '数据存储', '备份与恢复', '数据备份', '数据库', '存储管理');
branch(cs, '数值计算', '科学计算');
branch(cs, '算法与数据结构', '数据结构', '算法设计', '计算机算法');
branch('摄影', '后期处理', '摄影后期', '照片后期', '修图工作流', '影调调整', '照片处理');
branch('摄影', '光线与色彩', '光影设计', '摄影用光');
branch('摄影', '构图与选片', '摄影构图', '选片');
branch('地理信息', '地图制图', '地图设计', '地图配准', '制图学', '地图制图学', '地图可视化');
branch('地理信息', '轨迹处理', 'GPS轨迹', '轨迹分析', '地理轨迹');
branch('物理学', '航天动力学', '轨道力学', '轨道动力学');
branch('医学', '呼吸系统', '肺功能检查', '呼吸系统检查', '呼吸医学', '呼吸系统疾病');
branch('医学', '耳鼻喉科', '鼻科检查', '耳鼻喉科学');
branch('谜题', '文字谜题', '文字谜', '文字解谜');

const roots = new Map<string, string>();
function root(domain: string, ...aliases: string[]) {
  for (const name of [domain, ...aliases]) roots.set(normalize(name), domain);
}
root(cs, '计算机', '计算机科学与技术', '计算机技术', '信息技术', '计算机与信息技术', '计算机应用');
root('游戏', '电子游戏', '电脑游戏', '游戏攻略', '电子游戏攻略', '视频游戏');
root('地理信息', '地理信息系统', '地理信息科学', 'GIS', '地理空间信息');
root('摄影', '摄影技术', '摄影艺术');
root('谜题', '解谜', '谜题解法', '谜题与解谜', '谜题设计');
root('医学', '临床医学', '医学与健康');
root('物理学', '物理');
root('生活', '日常生活', '生活方式');
root('旅行', '旅游');

export function category(path: Path): Path {
  if (path.path && path.path.length >= 2) {
    const nodes = path.path.map((n) => n.trim());
    return { domain: nodes[0], section: nodes[nodes.length - 1], path: nodes };
  }
  const name = normalize(path.domain);
  const domain = roots.get(name) ?? path.domain.trim();
  const nested = branches.get(name);
  if (nested) return nested;
  const section = path.section.trim();
  const sub = branches.get(normalize(section));
  if (sub?.domain === domain) return sub;
  if (domain === '游戏' && /^(?:KSP|坎巴拉太空计划)/i.test(section))
    return { domain, section: '坎巴拉太空计划' };
  // A novel discipline remains discoverable. Never guess from a title,
  // a project name or a substring shared by unrelated disciplines.
  return { domain, section };
}

export function classified(entry: KnowledgeEntry): KnowledgeEntry {
  const e = entry.edition;
  if (!e) return entry;
  const path = category(e);
  if (e.domain === path.domain && e.section === path.section) return entry;
  return {
    ...entry,
    edition: { ...e, ...path },
    organization: entry.organization && {
      ...entry.organization,
      topic: entry.organization.topic === e.domain ? path.domain : entry.organization.topic,
      tags: [...new Set([...(entry.organization.tags ?? []), e.domain, e.section, path.section])],
    },
  };
}

// Map known old topic spellings for deletion checks. Restrict the match
// to this branch: a name under networking must not hide one under graphics.
export function categoryNames(path: Path) {
  const canonical = category(path);
  const names = new Set([path.domain, canonical.domain]);
  for (const [name, domain] of roots) if (domain === canonical.domain) names.add(name);
  for (const [name, p] of branches)
    if (p.domain === canonical.domain && p.section === canonical.section) names.add(name);
  return [...names];
}
