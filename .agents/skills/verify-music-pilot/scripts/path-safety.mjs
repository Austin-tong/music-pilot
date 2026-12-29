import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export const MANAGED_MARKER_FILE = '.verify-music-pilot-managed';

/** 符号链接跟随跳数上限，防止自指链接环导致死循环。 */
const MAX_SYMLINK_HOPS = 40;

/**
 * 规范化解析真实绝对路径：
 * 1) 逐层向上回溯尚不存在的尾段，直到命中真实存在的祖先；
 * 2) 命中符号链接时——**包括悬空符号链接**——一律用 readlinkSync 跟随并继续解析。
 *    这是关键：existsSync 对悬空链接返回 false，若只用 existsSync 判断，
 *    指向受保护目录的悬空链接（例如 /tmp/link -> $HOME/.music-pilot/key）
 *    会被当成普通不存在路径而绕过保护校验，随后写入时却会顺着链接落进保护区；
 * 3) 命中真实存在的非链接路径后，用 realpathSync 规范化祖先链上的符号链接。
 */
export function canonicalizePath(targetPath) {
  let current = resolve(targetPath);
  const trailing = [];
  let symlinkHops = 0;

  for (;;) {
    let stats = null;
    try {
      stats = lstatSync(current);
    } catch {
      stats = null;
    }

    if (stats === null) {
      const parent = dirname(current);
      if (parent === current) {
        break;
      }
      trailing.unshift(current.slice(parent.length).replace(/^[/\\]+/, ''));
      current = parent;
      continue;
    }

    if (stats.isSymbolicLink()) {
      if (symlinkHops >= MAX_SYMLINK_HOPS) {
        break;
      }
      symlinkHops += 1;
      let linkTarget;
      try {
        linkTarget = readlinkSync(current);
      } catch {
        break;
      }
      current = isAbsolute(linkTarget)
        ? resolve(linkTarget)
        : resolve(dirname(current), linkTarget);
      continue;
    }

    let base = resolve(current);
    try {
      base = realpathSync(current);
    } catch {
      base = resolve(current);
    }
    return trailing.length > 0 ? join(base, ...trailing) : base;
  }

  const fallback = resolve(current);
  return trailing.length > 0 ? join(fallback, ...trailing) : fallback;
}

/**
 * 写入前守卫：目标路径若已是符号链接（含悬空链接），一律拒绝跟随写入，
 * 防止 writeFileSync 顺着链接把内容写进受保护目录。
 * 目标不存在或为普通文件/目录时返回 null（可安全新建/覆盖）。
 */
export function getSymlinkPathReason(targetPath) {
  let stats;
  try {
    stats = lstatSync(targetPath);
  } catch {
    return null;
  }
  if (!stats.isSymbolicLink()) {
    return null;
  }
  let linkTarget = '(无法读取链接目标)';
  try {
    linkTarget = readlinkSync(targetPath);
  } catch {
    // 保留占位文案
  }
  return `refusing to write through symbolic link: ${targetPath} -> ${linkTarget}`;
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
