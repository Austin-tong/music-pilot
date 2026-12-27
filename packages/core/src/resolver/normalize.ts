import type { VariantKind } from '../domain/types.js';

const VARIANT_PATTERNS: ReadonlyArray<{ kind: VariantKind; pattern: RegExp }> = [
  {
    kind: 'cover',
    pattern: /\b(cover|tribute|翻唱|致敬版)\b|翻唱/i
  },
  {
    kind: 'live',
    pattern: /\b(live|concert|unplugged|acoustic live|tour)\b|现场|演唱会/i
  },
  {
    kind: 'instrumental',
    pattern: /\b(instrumental|karaoke|off vocal|accompaniment|backing track|纯音乐|伴奏|卡拉ok)\b|伴奏|纯音乐|卡拉ok/i
  },
  {
    kind: 'remix',
    pattern: /\b(remix|mix|dj|edit|bootleg|mashup|extended|speed up|slowed|reverb|remixed)\b|混音|电音版|加速版|降速版/i
  },
  {
    kind: 'unofficial_clip',
    pattern: /\b(clip|cut|snippet|tik\s*tok|douyin|片段|剪辑)\b|片段|剪辑/i
  }
];

const NOISE_WORDS_PATTERN = /\b(remaster(?:ed)?|stereo|mono|explicit|clean|single|version|ver\.?)\b/gi;

/**
 * 基于曲名与专辑中的关键词粗判版本类型，用于 L2 确定性匹配时的原版保护。
 */
export function detectVariantKind(
  title: string,
  album: string | null = null,
  hint?: VariantKind
): VariantKind {
  if (hint && hint !== 'original') {
    return hint;
  }
  const combined = album ? `${title} ${album}` : title;
  for (const entry of VARIANT_PATTERNS) {
    if (entry.pattern.test(combined)) {
      return entry.kind;
    }
  }
  return hint ?? 'original';
}

/**
 * 归一化曲名/艺人用于 L2 确定性比较。
 * 保留中文与字母数字，折叠空白、全角/半角差异及标点。
 */
export function normalizeText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d'"`·•\-_/\\()[\]{}【】（）「」『』.,!?;:：，。！？、]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 判断曲名或艺人中是否包含干扰性版本修饰词（如 Live / Cover / Remix / Karaoke / DJ / Remastered）。
 */
export function hasVariantNoise(value: string): boolean {
  if (detectVariantKind(value) !== 'original') {
    return true;
  }
  return NOISE_WORDS_PATTERN.test(value);
}

export function normalizeIsrc(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const cleaned = value.trim().toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(cleaned) ? cleaned : null;
}
