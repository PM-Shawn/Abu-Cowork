import { globSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const CHROMIUM_EXECUTABLE_ENV = 'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH';
const REMOTE_DEBUGGING_FLAG = '--' + 'remote-debugging-';
const MODULE_EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.mjs', '.cjs', '.js'];
const INDEX_FILES = ['/index.ts', '/index.tsx', '/index.mts', '/index.mjs', '/index.cjs', '/index.js'];

interface ImportedCall {
  specifier: string;
  member: string;
}

interface FileAnalysis {
  directlyLaunches: boolean;
  imports: ImportedCall[];
}

function parseSource(file: string, text: string) {
  const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, kind);
  const bindings = new Map<string, ImportedCall>();
  const functions = new Map<string, ts.Node>();
  const exports = new Map<string, string>();
  const reexports = new Map<string, ImportedCall>();
  const stars: string[] = [];
  for (const node of source.statements) {
    if (ts.isImportDeclaration(node) && node.importClause && !node.importClause.isTypeOnly && ts.isStringLiteralLike(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const { name, namedBindings } = node.importClause;
      if (name) bindings.set(name.text, { specifier, member: 'default' });
      if (namedBindings && ts.isNamespaceImport(namedBindings)) bindings.set(namedBindings.name.text, { specifier, member: '*' });
      if (namedBindings && ts.isNamedImports(namedBindings)) {
        for (const item of namedBindings.elements) {
          if (!item.isTypeOnly) bindings.set(item.name.text, { specifier, member: (item.propertyName ?? item.name).text });
        }
      }
    }
    if (ts.isFunctionDeclaration(node)) {
      if (node.name) functions.set(node.name.text, node);
      if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) functions.set('default', node);
    }
    if (ts.isVariableStatement(node)) {
      for (const item of node.declarationList.declarations) {
        if (ts.isIdentifier(item.name) && item.initializer) functions.set(item.name.text, item.initializer);
      }
    }
    if (ts.isExportAssignment(node)) {
      if (ts.isIdentifier(node.expression)) exports.set('default', node.expression.text);
      else functions.set('default', node.expression);
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      const specifier = node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier) && node.moduleSpecifier.text;
      if (specifier && !node.exportClause) stars.push(specifier);
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const item of node.exportClause.elements) {
          if (item.isTypeOnly) continue;
          const member = (item.propertyName ?? item.name).text;
          if (specifier) reexports.set(item.name.text, { specifier, member });
          else exports.set(item.name.text, member);
        }
      }
    }
  }
  // A caller following one export visits only its body. Resolve module-level bindings before that visit.
  for (const node of source.statements) {
    if (!ts.isVariableStatement(node)) continue;
    for (const item of node.declarationList.declarations) bindModuleVariable(item, bindings);
  }
  return { source, bindings, functions, exports, reexports, stars };
}

function importedModule(expression: ts.Expression): string | undefined {
  if (ts.isAwaitExpression(expression) || ts.isParenthesizedExpression(expression)) return importedModule(expression.expression);
  if (!ts.isCallExpression(expression)) return;
  const [path] = expression.arguments;
  if (path && ts.isStringLiteralLike(path) && (expression.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(expression.expression) && expression.expression.text === 'require'))) return path.text;
}

function bindModuleVariable({ name, initializer }: ts.VariableDeclaration, bindings: Map<string, ImportedCall>) {
  if (!initializer) return;
  const binding = ts.isIdentifier(initializer) ? bindings.get(initializer.text) : undefined;
  const specifier = binding?.member === '*' ? binding.specifier : importedModule(initializer);
  if (!specifier) return;
  if (ts.isIdentifier(name)) bindings.set(name.text, { specifier, member: '*' });
  if (!ts.isObjectBindingPattern(name)) return;
  for (const item of name.elements) {
    const key = item.propertyName ?? item.name;
    if (!item.dotDotDotToken && ts.isIdentifier(item.name) && (ts.isIdentifier(key) || ts.isStringLiteralLike(key))) {
      bindings.set(item.name.text, { specifier, member: key.text });
    }
  }
}

function analyzeSource(module: ReturnType<typeof parseSource>, member?: string): FileAnalysis {
  const { source, functions } = module;
  const bindings = new Map(module.bindings);
  const memberCalls = new Set<string>();
  const bareCalls = new Set<string>();
  const localFunctions = new Set<string>();
  const imports: ImportedCall[] = [];
  const aliases = new Map<string, string>();
  const values = new Map<string, ts.Expression>();
  const processes: ts.CallExpression[] = [];
  let launches = false;
  let childStdio = false;
  let forwardingCdpDepth = 0;

  function visit(node: ts.Node) {
    const entersForwardingCdp = (ts.isPropertyAssignment(node) || ts.isMethodDeclaration(node))
      && ts.isIdentifier(node.name) && node.name.text === 'cdp';
    if (entersForwardingCdp) forwardingCdpDepth++;

    if (ts.isFunctionDeclaration(node) && node.name) {
      localFunctions.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
      && (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))) {
      localFunctions.add(node.name.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      bindModuleVariable(node, bindings);
      if (ts.isIdentifier(node.name)) values.set(node.name.text, node.initializer);
    }
    if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) aliases.set(node.name.text, key.text);
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const target = node.expression;
      const receiver = ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target) ? target.expression : undefined;
      const name = ts.isPropertyAccessExpression(target) ? target.name.text
        : ts.isElementAccessExpression(target) && ts.isStringLiteralLike(target.argumentExpression) ? target.argumentExpression.text
        : ts.isIdentifier(target) ? target.text : undefined;
      if (name && (name !== 'cdp' || !forwardingCdpDepth)) {
        (receiver ? memberCalls : bareCalls).add(name);
        if (!receiver && aliases.get(name) === 'cdp' && !forwardingCdpDepth) memberCalls.add('cdp');
        if (receiver) {
          const receiverName = ts.isIdentifier(receiver) ? receiver.text : ts.isPropertyAccessExpression(receiver) ? receiver.name.text : '';
          const binding = bindings.get(receiverName);
          const specifier = importedModule(receiver);
          if (specifier) imports.push({ specifier, member: name });
          if (binding?.member === '*') imports.push({ specifier: binding.specifier, member: name });
          if ((receiverName === 'chromium' || binding?.member === 'chromium')
            && ['launch', 'launchPersistentContext', 'launchServer'].includes(name)) launches = true;
        }
        if (ts.isCallExpression(node) && ['spawn', 'spawnSync', 'execFile', 'execFileSync'].includes(name)) processes.push(node);
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'stdio') childStdio = true;
    ts.forEachChild(node, visit);
    if (entersForwardingCdp) forwardingCdpDepth--;
  }
  if (member === undefined) visit(source);
  else {
    const forwarded = module.reexports.get(member);
    if (forwarded) imports.push(forwarded);
    else {
      const local = module.exports.get(member) ?? member;
      if (functions.has(local) || bindings.has(local)) bareCalls.add(local);
      else for (const specifier of module.stars) imports.push({ specifier, member });
    }
  }
  // Visiting a helper can add further calls to this set. Each name is visited once.
  for (const name of bareCalls) {
    const binding = bindings.get(name);
    if (binding) imports.push(binding);
    const body = functions.get(name);
    if (member !== undefined && body) visit(body);
  }

  const seen = new Set<ts.Node>();
  function chromiumArgument(node: ts.Node): boolean {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isIdentifier(node)) {
      if ((aliases.get(node.text) ?? node.text) === CHROMIUM_EXECUTABLE_ENV) return true;
      const value = values.get(node.text) ?? functions.get(node.text);
      if (value && ts.isExpression(value)) return chromiumArgument(value);
    }
    if (ts.isStringLiteralLike(node)) return node.text.startsWith(REMOTE_DEBUGGING_FLAG) || node.text === CHROMIUM_EXECUTABLE_ENV;
    if (ts.isTemplateExpression(node) && node.head.text.startsWith(REMOTE_DEBUGGING_FLAG)) return true;
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'executablePath') return true;
    return ts.forEachChild(node, child => chromiumArgument(child) || undefined) === true;
  }

  const hasCall = (name: string) => memberCalls.has(name) || (bareCalls.has(name) && !localFunctions.has(name));

  const directlyLaunches = Boolean(
    launches
    || hasCall('chromiumWorker')
    || hasCall('ownedChromium')
    || hasCall('launchChromium')
    || processes.some(call => call.arguments.slice(0, 2).some(chromiumArgument))
    || (hasCall('cdp') && !(hasCall('attachEnvironment') && hasCall('duplexPair')))
    || (hasCall('BrowserPipe') && (childStdio || hasCall('spawn')))
    || (hasCall('connectOverCDP') && !bareCalls.has('workerCdpStream') && !memberCalls.has('workerCdpStream')),
  );

  return { directlyLaunches, imports };
}

function resolveRepoHelperImport(
  fromAbsolutePath: string,
  specifier: string,
  hasFile: (candidate: string) => boolean,
): string | undefined {
  let base: string | undefined;
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    base = resolve(dirname(fromAbsolutePath), specifier);
  } else if (specifier.startsWith('@/')) {
    base = resolve(root, 'src', specifier.slice(2));
  } else {
    return undefined;
  }
  const rel = relative(root, base).split(sep).join('/');
  if (rel.startsWith('..') || rel.includes('node_modules/')) return undefined;
  const stripped = /\.(?:[cm]?js)$/.test(base) ? base.replace(/\.(?:[cm]?js)$/, '') : undefined;
  const bases = stripped ? [base, stripped] : [base];
  for (const candidateBase of bases) {
    for (const ext of MODULE_EXTENSIONS) {
      const candidate = candidateBase + ext;
      if (/\.[cm]?[jt]sx?$/.test(candidate) && hasFile(candidate)) return candidate;
    }
    for (const indexFile of INDEX_FILES) {
      const candidate = candidateBase + indexFile;
      if (hasFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function createChromiumDetector(virtualFiles?: ReadonlyMap<string, string>) {
  const modules = new Map<string, ReturnType<typeof parseSource>>();
  const resultCache = new Map<string, boolean>();
  const fileCache = new Map<string, boolean>();
  const importCache = new Map<string, string | null>();
  const hasFile = (candidate: string) => {
    if (virtualFiles) return virtualFiles.has(candidate);
    let cached = fileCache.get(candidate);
    if (cached === undefined) {
      cached = statSync(candidate, { throwIfNoEntry: false })?.isFile() === true;
      fileCache.set(candidate, cached);
    }
    return cached;
  };
  const readSource = (candidate: string) => virtualFiles
    ? virtualFiles.get(candidate)!
    : readFileSync(candidate, 'utf8');
  const resolveCached = (fromPath: string, specifier: string) => {
    const key = `${fromPath}\0${specifier}`;
    let cached = importCache.get(key);
    if (cached === undefined) {
      cached = resolveRepoHelperImport(fromPath, specifier, hasFile) ?? null;
      importCache.set(key, cached);
    }
    return cached ?? undefined;
  };

  function getAnalysis(absolutePath: string, member?: string, inlineText?: string): FileAnalysis {
    if (member === undefined) return analyzeSource(parseSource(absolutePath, inlineText ?? readSource(absolutePath)));
    let cached = modules.get(absolutePath);
    if (!cached) {
      cached = parseSource(absolutePath, readSource(absolutePath));
      modules.set(absolutePath, cached);
    }
    return analyzeSource(cached, member);
  }

  function checkModule(absolutePath: string, active: Set<string>, inlineText?: string, member?: string): { launches: boolean; hitCycle: boolean } {
    const key = absolutePath + '\0' + (member ?? '');
    if (inlineText === undefined) {
      const cached = resultCache.get(key);
      if (cached !== undefined) return { launches: cached, hitCycle: false };
    }
    if (active.has(key)) return { launches: false, hitCycle: true };
    active.add(key);
    try {
      const analysis = getAnalysis(absolutePath, member, inlineText);
      if (analysis.directlyLaunches) {
        if (inlineText === undefined) resultCache.set(key, true);
        return { launches: true, hitCycle: false };
      }
      let sawCycle = false;
      for (const { specifier, member: called } of analysis.imports) {
        const resolved = resolveCached(absolutePath, specifier);
        if (!resolved) continue;
        const child = checkModule(resolved, active, undefined, called);
        if (child.launches) {
          if (inlineText === undefined) resultCache.set(key, true);
          return { launches: true, hitCycle: false };
        }
        sawCycle ||= child.hitCycle;
      }
      if (inlineText === undefined && !sawCycle) {
        resultCache.set(key, false);
      }
      return { launches: false, hitCycle: sawCycle };
    } finally {
      active.delete(key);
    }
  }

  return (file: string, inlineText?: string) => checkModule(resolve(root, file), new Set(), inlineText).launches;
}

export function defaultTestFiles(include: string[], exclude: string[]) {
  return globSync(include, { cwd: root, exclude }).map(file => file.split(sep).join('/')).sort();
}
