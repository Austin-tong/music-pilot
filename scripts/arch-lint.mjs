import { readdirSync, readFileSync } from 'node:fs'
import { posix as path } from 'node:path'
import ts from 'typescript'

// Reuse the repository's TypeScript parser: comments, strings and import aliases are not casts.
const MAX_AS_ASSERTIONS = 76
const rawWrites = new Set(['writeFileSync', 'renameSync', 'unlinkSync'])
const violations = []
const assertions = []

function* sourceFiles(dir) {
  for (const entry of readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = `${dir}/${entry.name}`
    if (entry.isDirectory()) yield* sourceFiles(file)
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(file)) yield file
  }
}

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier
  if (ts.isExternalModuleReference(node)) return node.expression
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal
  if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0]
}

function isQrPreview(source, node) {
  if (source.fileName !== 'src/cli.ts' || !ts.isIdentifier(node) || node.text !== 'writeFileSync') return false
  const parent = node.parent
  if (ts.isImportSpecifier(parent) && !parent.propertyName) {
    return parent.parent.parent.parent.moduleSpecifier?.text === 'node:fs'
  }
  // Allow only the marked write of the transient QR image, not arbitrary writes from the CLI.
  return ts.isCallExpression(parent) && parent.expression === node &&
    parent.getText(source) === "writeFileSync(file, Buffer.from(handle.image.slice('data:image/png;base64,'.length), 'base64'), { mode: 0o600 })" &&
    /^\s*\/\/ arch-lint: qr-preview — /u.test(source.text.slice(parent.getFullStart(), parent.getStart(source)))
}

function inspect(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  let seenQrWrite = false
  const report = (node, rule, message) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
    violations.push(`${file}:${line + 1}:${character + 1} [${rule}] ${message}`)
  }

  function visit(node) {
    if (ts.isAsExpression(node)) assertions.push({ node: node.type, report })

    // Check references (including aliased imports and namespace member access), not just direct calls.
    const parent = node.parent
    if (file !== 'src/core/store.ts' && rawWrites.has(node.text) &&
      (ts.isIdentifier(node) || (ts.isStringLiteralLike(node) &&
        ((ts.isElementAccessExpression(parent) && parent.argumentExpression === node) || parent.name === node ||
          ((ts.isBindingElement(parent) || ts.isImportSpecifier(parent)) && parent.propertyName === node))))) {
      if (isQrPreview(source, node) && (ts.isImportSpecifier(node.parent) || !seenQrWrite)) {
        if (ts.isCallExpression(node.parent)) seenQrWrite = true
      } else {
        report(node, 'store-write', `禁止绕过状态存储使用 ${node.text}；请使用 src/core/store.ts 的 saveJson + withScopeLock。`)
      }
    }

    const specifier = moduleSpecifier(node)
    if (specifier && ts.isStringLiteralLike(specifier) && /^\.{1,2}\//.test(specifier.text)) {
      const target = path.normalize(path.join(path.dirname(file), specifier.text))
      if (target === 'tests' || target.startsWith('tests/')) {
        report(specifier, 'src-to-tests', 'src/ 不得依赖 tests/；请让测试反向引用生产代码，或将通用实现移入生产模块。')
      }
      if (/^src\/(core|platforms|watch)\//.test(file) && /^src\/(server|cli)(\.[cm]?[jt]s)?$/.test(target)) {
        report(specifier, 'layer-direction', 'core/、platforms/、watch/ 不得反向依赖 server.ts 或 cli.ts；请由入口注入依赖，或提取到下层模块。')
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

function isDocOrSrcTarget(text) {
  const normalized = path.normalize(text.replaceAll('\\', '/'))
  return /(?:^|\/)README\.md$/i.test(normalized) || /^(?:\.\.\/)*src(?:\/|$)|\/src(?:\/|$)/.test(normalized)
}

function isPathJoinOrResolveCall(node) {
  if (!ts.isCallExpression(node)) return false
  const expr = node.expression
  const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : ''
  return name === 'join' || name === 'resolve'
}

function hasDocOrSrcPathLiteral(node) {
  let found = false
  function walk(cur) {
    if (found) return
    if (ts.isStringLiteralLike(cur) && isDocOrSrcTarget(cur.text)) {
      found = true
      return
    }
    if (isPathJoinOrResolveCall(cur)) {
      const parts = cur.arguments.filter((arg) => ts.isStringLiteralLike(arg)).map((arg) => arg.text)
      if (parts.length > 0 && isDocOrSrcTarget(parts.join('/'))) {
        found = true
        return
      }
    }
    ts.forEachChild(cur, walk)
  }
  walk(node)
  return found
}

function isFileReadCall(node) {
  if (!ts.isCallExpression(node)) return false
  const expr = node.expression
  const name = ts.isIdentifier(expr) ? expr.text : ts.isPropertyAccessExpression(expr) ? expr.name.text : ''
  return name === 'readFileSync' || name === 'readFile'
}

function inspectTest(file) {
  const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const report = (node, rule, message) => {
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source))
    violations.push(`${file}:${line + 1}:${character + 1} [${rule}] ${message}`)
  }

  function visit(node) {
    if (ts.isStringLiteralLike(node) && /(?:^|\/)README\.md$/i.test(node.text)) {
      report(node, 'no-doc-grep-test', '测试只能验证真实运行时行为，禁止 grep README 或源码注释。')
    }
    if (isFileReadCall(node) && node.arguments[0] && hasDocOrSrcPathLiteral(node.arguments[0])) {
      report(node, 'no-doc-grep-test', '测试只能验证真实运行时行为，禁止 grep README 或源码注释。')
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

for (const file of sourceFiles('src')) inspect(file)
for (const file of sourceFiles('tests')) inspectTest(file)
if (assertions.length > MAX_AS_ASSERTIONS) {
  // The cap is global; list all sites so the offending change can be found from the diff.
  for (const { node, report } of assertions) {
    report(node, 'as-ratchet', `src/ 的 as 强转共 ${assertions.length} 处（上限 ${MAX_AS_ASSERTIONS}）；请使用类型守卫、控制流收窄或泛型。`)
  }
}

if (violations.length) {
  console.error(violations.join('\n'))
  process.exitCode = 1
} else {
  console.log(`架构 lint 通过（src/ as 强转：${assertions.length}/${MAX_AS_ASSERTIONS}）`)
}
