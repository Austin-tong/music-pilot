import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const MANAGED_MARKER_FILE = '.verify-music-pilot-managed';

/**
 * 规范化解析真实绝对路径：即使目标叶子目录尚未创建，也会向上找到
 * 最近存在的祖先目录并执行 realpathSync，以消除符号链接与相对路径歧义。
 */
export function canonicalizePath(targetPath) {
  let current = resolve(targetPath);
  const trailing = [];

  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    trailing.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
    current = parent;
  }

  let base = current;
  if (existsSync(current)) {
    try {
      base = realpathSync(current);
    } catch {
      base = resolve(current);
    }
  }

  return trailing.length > 0 ? join(base, ...trailing) : base;
}

/**
 * 判断 child 是否与 parent 相同或位于 parent 目录内部。
 */
export function isSameOrNested(parentPath, childPath) {
  const rel = relative(parentPath, childPath);
  if (rel === '') {
    return true;
  }
  const isOutsideParent = rel === '..' || rel.startsWith(`..${sep}`);
  return !isOutsideParent && !isAbsolute(rel);
}

/**
 * 判断目标目录是否命中受保护路径（文件系统根目录、用户主目录、真实 ~/.music-pilot 及其内部）。
 */
export function getProtectedPathReason(realDataDir, homeDirOverride = homedir()) {
  const rootDir = parse(realDataDir).root;
  if (realDataDir === rootDir) {
    return `refusing protected root directory: ${realDataDir}`;
  }

  const realHome = canonicalizePath(homeDirOverride);
  if (realDataDir === realHome) {
    return `refusing protected home directory: ${realDataDir}`;
  }

  const realDefaultVault = join(realHome, '.music-pilot');
  if (isSameOrNested(realDefaultVault, realDataDir)) {
    return `refusing protected default music-pilot data directory: ${realDataDir}`;
  }

  return null;
}

/**
 * 校验 dataDir 与 evidenceDir 之间不存在相同或互为父子嵌套关系。
 */
export function getOverlapReason(realDataDir, realEvidenceDir) {
  if (!realEvidenceDir) {
    return null;
  }
  if (realDataDir === realEvidenceDir) {
    return `evidenceDir must not equal dataDir: ${realDataDir}`;
  }
  if (isSameOrNested(realDataDir, realEvidenceDir)) {
    return `evidenceDir (${realEvidenceDir}) must not be nested inside dataDir (${realDataDir})`;
  }
  if (isSameOrNested(realEvidenceDir, realDataDir)) {
    return `dataDir (${realDataDir}) must not be nested inside evidenceDir (${realEvidenceDir})`;
  }
  return null;
}
