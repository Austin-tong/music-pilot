import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

/**
 * 解析默认控制台构建产物目录（兼容仓库根、packages/server 子目录与 dist 编译产物启动）。
 */
export function resolveDefaultWebDistDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'packages/web/dist'),
    path.resolve(process.cwd(), '../web/dist'),
    path.resolve(import.meta.dirname, '../../web/dist'),
    path.resolve(import.meta.dirname, '../../../packages/web/dist'),
    path.resolve(import.meta.dirname, '../../../../packages/web/dist')
  ];
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'index.html'))) {
      return candidate;
    }
  }
  return null;
}

function getPathname(rawUrl: string): string {
  const qIndex = rawUrl.indexOf('?');
  return qIndex === -1 ? rawUrl : rawUrl.slice(0, qIndex);
}

function isApiPath(pathname: string): boolean {
  return (
    pathname === '/v1' ||
    pathname.startsWith('/v1/') ||
    pathname === '/health' ||
    pathname.startsWith('/health/')
  );
}

function isInsideRoot(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(rootDir, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function getCacheControl(ext: string, isEntryHtml: boolean): string {
  if (isEntryHtml) {
    return 'no-cache';
  }
  if (ext === '.js' || ext === '.css' || ext === '.woff2' || ext === '.woff' || ext === '.svg' || ext === '.png') {
    return 'public, max-age=31536000, immutable';
  }
  return 'public, max-age=3600';
}

/**
 * 尝试托管静态资源或 SPA HTML 回退。
 * 返回 true 表示已处理响应；返回 false 表示应交回 JSON 404 处理器。
 */
export function tryServeWebAsset(
  webDistDir: string,
  request: FastifyRequest,
  reply: FastifyReply
): boolean {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return false;
  }

  const pathname = getPathname(request.url);
  if (isApiPath(pathname)) {
    return false;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return false;
  }

  if (decodedPath.includes('\0')) {
    return false;
  }

  const resolvedRoot = path.resolve(webDistDir);
  const relativeRequestPath = decodedPath.replace(/^\/+/, '');
  const requestedFile = path.resolve(resolvedRoot, relativeRequestPath);

  if (relativeRequestPath.length > 0 && isInsideRoot(resolvedRoot, requestedFile)) {
    if (existsSync(requestedFile)) {
      const stat = statSync(requestedFile);
      if (stat.isFile()) {
        const ext = path.extname(requestedFile).toLowerCase();
        const contentType = MIME_TYPES[ext] ?? 'application/octet-stream';
        const isEntryHtml = ext === '.html';
        void reply
          .code(200)
          .header('Content-Type', contentType)
          .header('Cache-Control', getCacheControl(ext, isEntryHtml))
          .send(request.method === 'HEAD' ? undefined : readFileSync(requestedFile));
        return true;
      }
    }
  }

  // SPA 回退仅适用于无扩展名的页面导航路径（如 /、/connections、/activity），避免不存在的静态资源返回 HTML
  const hasFileExtension = path.posix.extname(decodedPath).length > 0;
  if (hasFileExtension) {
    return false;
  }

  const indexPath = path.join(resolvedRoot, 'index.html');
  if (!existsSync(indexPath)) {
    return false;
  }

  void reply
    .code(200)
    .header('Content-Type', 'text/html; charset=utf-8')
    .header('Cache-Control', 'no-cache')
    .send(request.method === 'HEAD' ? undefined : readFileSync(indexPath));
  return true;
}
