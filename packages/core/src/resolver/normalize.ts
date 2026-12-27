import type { VariantKind } from '../domain/types.js';

/**
 * 在括号/后缀等版本标签位置匹配的模式，避免将《Live and Let Die》《Cover Me》等正文词误判为变体。
 */
const LABEL_VARIANT_PATTERNS: ReadonlyArray<{ kind: VariantKind; pattern: RegExp }> = [
  {
    kind: 'cover',
    pattern:
      /(?:^|[\s\-_/])(?:cover|tribute)(?:\s+ver(?:sion)?)?$|[(（[【]\s*(?:cover|tribute)(?:\s+[^)）\]】]*)?[)）\]】]|翻唱|致敬版/i
  },
  {
    kind: 'live',
    pattern:
      /(?:^|[\s\-_/])(?:live|concert|unplugged|acoustic\s+live)(?:\s*(?:at|on|in|from|ver(?:sion)?|版|\d{4}).*)?$|[(（[【]\s*(?:live|concert|unplugged|acoustic\s+live)(?:\s+[^)）\]】]*)?[)）\]】]|现场版?|現場版?|演唱会|演唱會/i
  },
  {
    kind: 'instrumental',
    pattern:
      /(?:^|[\s\-_/])(?:instrumental|karaoke|off\s*vocal|accompaniment|backing\s*track)(?:\s*(?:ver(?:sion)?|版))?$|[(（[【]\s*(?:instrumental|karaoke|off\s*vocal|accompaniment|backing\s*track)(?:\s+[^)）\]】]*)?[)）\]】]|纯音乐|純音樂|伴奏版?|卡拉\s*ok/i
  },
  {
    kind: 'remix',
    pattern:
      /(?:^|[\s\-_/])(?:remix|remixed|radio\s+edit|club\s+edit|dj\s*(?:版|mix|edit)?|bootleg|mashup|extended\s+mix|speed\s*up|slowed(?:\s*\+\s*reverb)?)(?:\s*(?:ver(?:sion)?|版))?$|[(（[【]\s*(?:[^)）\]】]*\b)?(?:remix|remixed|mix|dj|edit|bootleg|mashup|extended|speed\s*up|slowed|reverb)\b[^)）\]】]*[)）\]】]|混音版?|电音版|電音版|加速版|降速版|dj版/i
  },
  {
    kind: 'unofficial_clip',
    pattern:
      /(?:[-_/]\s*|\b(?:short|radio|tik\s*tok|douyin)\s+)(?:clip|cut|snippet|short\s+ver(?:sion)?)(?:\s*(?:ver(?:sion)?|版))?$|[(（[【]\s*(?:clip|cut|snippet|tik\s*tok|douyin|片段|剪辑|剪輯)[^)）\]】]*[)）\]】]|片段版?|剪辑版?|剪輯版?/i
  }
];

const NOISE_WORDS_PATTERN = /\b(?:remaster(?:ed)?|stereo|mono|explicit|clean|single|version|ver\.?)\b/i;

/**
 * 统一执行 NFKC 规范化，将全角字母与数字（如 Ｌｉｖｅ、ＤＪ版）折叠为标准半角形式。
 */
function foldWidth(value: string): string {
  return value.normalize('NFKC');
}

/**
 * 基于曲名与专辑中的版本标签粗判版本类型，用于 L2 确定性匹配时的原版保护。
 */
export function detectVariantKind(
  title: string,
  album: string | null = null,
  hint?: VariantKind
): VariantKind {
  if (hint && hint !== 'original') {
    return hint;
  }
  const normalizedTitle = foldWidth(title).trim();
  const normalizedAlbum = album ? foldWidth(album).trim() : '';

  for (const entry of LABEL_VARIANT_PATTERNS) {
    if (entry.pattern.test(normalizedTitle)) {
      return entry.kind;
    }
  }
  if (normalizedAlbum) {
    for (const entry of LABEL_VARIANT_PATTERNS) {
      if (entry.pattern.test(normalizedAlbum)) {
        return entry.kind;
      }
    }
  }
  return hint ?? 'original';
}

/**
 * 归一化曲名/艺人用于 L2 确定性比较。
 * 保留中文与字母数字，折叠空白、全角/半角差异及标点。
 */
export function normalizeText(value: string): string {
  return foldWidth(value)
    .toLowerCase()
    .replace(/[\u2018\u2019\u201c\u201d'"`·•\-_/\\()[\]{}【】（）「」『』.,!?;:：，。！？、]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 判断曲名或艺人中是否包含干扰性版本修饰词（非全局正则，无状态副作用）。
 */
export function hasVariantNoise(value: string): boolean {
  const normalized = foldWidth(value);
  if (detectVariantKind(normalized) !== 'original') {
    return true;
  }
  return NOISE_WORDS_PATTERN.test(normalized);
}

export function normalizeIsrc(value: string | null | undefined): string | null {
  if (!value) {
    return null;
  }
  const cleaned = foldWidth(value).trim().toUpperCase();
  return /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/.test(cleaned) ? cleaned : null;
}
