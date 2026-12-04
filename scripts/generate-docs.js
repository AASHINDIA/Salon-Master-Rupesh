#!/usr/bin/env node
/**
 * generate-docs.js
 *
 * Scans the backend source and generates an accurate code reference under
 * `docs/generated/`.
 *
 * It documents:
 *  - Mongoose models (fields, types, refs, defaults, indexes)
 *  - Express mounts and routes (method, full path, middleware, handler)
 *  - Controllers (exports + descriptions + route usage)
 *  - Services and feature modules
 *  - Every source file (purpose + exports)
 *  - Documentation gaps (missing header comments, inline handlers, etc.)
 *
 * Usage:
 *   node scripts/generate-docs.js                 # write/refresh docs
 *   node scripts/generate-docs.js --check         # fail if docs are stale
 *   node scripts/generate-docs.js --only=models,routes
 *   node scripts/generate-docs.js --fix-headers   # add header comments to files missing one
 *
 * No external dependencies. Deterministic output (safe for git diffs).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__filename), '..');
const SRC = path.join(ROOT, 'src');
const DOCS = path.join(ROOT, 'docs');
const OUT = path.join(DOCS, 'generated');

const argv = process.argv.slice(2);
const hasFlag = (name) => argv.includes(`--${name}`);
const getOption = (name) => {
  const prefix = `--${name}=`;
  const match = argv.find((arg) => arg.startsWith(prefix));
  return match ? match.slice(prefix.length) : null;
};

const CHECK = hasFlag('check');
const FIX_HEADERS = hasFlag('fix-headers');
const ONLY = (getOption('only') || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean);
const shouldBuild = (name) => ONLY.length === 0 || ONLY.includes(name);

/* ------------------------------------------------------------------ */
/* File helpers                                                        */
/* ------------------------------------------------------------------ */

const read = (file) => fs.readFileSync(file, 'utf8');
const rel = (file) => path.relative(ROOT, file).split(path.sep).join('/');
const exists = (file) => fs.existsSync(file);

const walk = (dir, out = []) => {
  if (!exists(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
};

const writeFile = (file, content) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
};

/* ------------------------------------------------------------------ */
/* Lightweight JS scanning (comments/strings aware)                    */
/* ------------------------------------------------------------------ */

/** Replace comments with spaces so regex indexes still line up. */
const maskComments = (src) => {
  const out = src.split('');
  let state = 'code';
  for (let i = 0; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];

    if (state === 'code') {
      if (c === '/' && n === '/') {
        state = 'line';
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
      } else if (c === '/' && n === '*') {
        state = 'block';
        out[i] = ' ';
        out[i + 1] = ' ';
        i += 1;
      } else if (c === "'") state = 'single';
      else if (c === '"') state = 'double';
      else if (c === '`') state = 'template';
      continue;
    }

    if (state === 'line') {
      if (c === '\n') state = 'code';
      else if (c !== '\r') out[i] = ' ';
      continue;
    }

    if (state === 'block') {
      if (c === '*' && n === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        state = 'code';
        i += 1;
      } else if (c !== '\n' && c !== '\r') {
        out[i] = ' ';
      }
      continue;
    }

    // Inside a string: keep characters, skip escapes, exit on the quote.
    if (c === '\\') i += 1;
    else if (
      (state === 'single' && c === "'") ||
      (state === 'double' && c === '"') ||
      (state === 'template' && c === '`')
    ) {
      state = 'code';
    }
  }
  return out.join('');
};

/** Return the text from `openIdx` to the matching closing bracket. */
const readBalanced = (src, openIdx) => {
  const open = src[openIdx];
  const close = open === '(' ? ')' : open === '{' ? '}' : open === '[' ? ']' : null;
  if (!close) return '';

  let depth = 0;
  let state = 'code';
  for (let i = openIdx; i < src.length; i += 1) {
    const c = src[i];
    const n = src[i + 1];

    if (state === 'code') {
      if (c === '/' && n === '/') {
        state = 'line';
        i += 1;
      } else if (c === '/' && n === '*') {
        state = 'block';
        i += 1;
      } else if (c === "'") state = 'single';
      else if (c === '"') state = 'double';
      else if (c === '`') state = 'template';
      else if (c === open) depth += 1;
      else if (c === close) {
        depth -= 1;
        if (depth === 0) return src.slice(openIdx, i + 1);
      }
      continue;
    }

    if (state === 'line') {
      if (c === '\n') state = 'code';
    } else if (state === 'block') {
      if (c === '*' && n === '/') {
        state = 'code';
        i += 1;
      }
    } else {
      if (c === '\\') i += 1;
      else if (
        (state === 'single' && c === "'") ||
        (state === 'double' && c === '"') ||
        (state === 'template' && c === '`')
      ) {
        state = 'code';
      }
    }
  }
  return src.slice(openIdx);
};

/** Split on a delimiter that is not inside brackets/strings/comments. */
const splitTopLevel = (text, delimiter = ',') => {
  const parts = [];
  let depth = 0;
  let start = 0;
  let state = 'code';

  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];

    if (state === 'code') {
      if (c === '/' && n === '/') {
        state = 'line';
        i += 1;
      } else if (c === '/' && n === '*') {
        state = 'block';
        i += 1;
      } else if (c === "'") state = 'single';
      else if (c === '"') state = 'double';
      else if (c === '`') state = 'template';
      else if (c === '(' || c === '{' || c === '[') depth += 1;
      else if (c === ')' || c === '}' || c === ']') depth -= 1;
      else if (c === delimiter && depth === 0) {
        parts.push(text.slice(start, i));
        start = i + 1;
      }
      continue;
    }

    if (state === 'line') {
      if (c === '\n') state = 'code';
    } else if (state === 'block') {
      if (c === '*' && n === '/') {
        state = 'code';
        i += 1;
      }
    } else {
      if (c === '\\') i += 1;
      else if (
        (state === 'single' && c === "'") ||
        (state === 'double' && c === '"') ||
        (state === 'template' && c === '`')
      ) {
        state = 'code';
      }
    }
  }

  parts.push(text.slice(start));
  return parts;
};

/** Index of the first top-level `:` in `text`, or -1. */
const findTopLevelColon = (text) => {
  let depth = 0;
  let state = 'code';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const n = text[i + 1];
    if (state === 'code') {
      if (c === '/' && n === '/') {
        state = 'line';
        i += 1;
      } else if (c === '/' && n === '*') {
        state = 'block';
        i += 1;
      } else if (c === "'") state = 'single';
      else if (c === '"') state = 'double';
      else if (c === '`') state = 'template';
      else if (c === '(' || c === '{' || c === '[') depth += 1;
      else if (c === ')' || c === '}' || c === ']') depth -= 1;
      else if (c === ':' && depth === 0) return i;
      continue;
    }
    if (state === 'line') {
      if (c === '\n') state = 'code';
    } else if (state === 'block') {
      if (c === '*' && n === '/') {
        state = 'code';
        i += 1;
      }
    } else {
      if (c === '\\') i += 1;
      else if (
        (state === 'single' && c === "'") ||
        (state === 'double' && c === '"') ||
        (state === 'template' && c === '`')
      ) {
        state = 'code';
      }
    }
  }
  return -1;
};

const cleanInline = (text) => String(text || '').replace(/\s+/g, ' ').trim();
const isSimpleName = (text) => /^[A-Za-z_$][\w$]*$/.test(String(text || '').trim());
const stripQuotes = (text) =>
  String(text || '')
    .trim()
    .replace(/^(['"])([\s\S]*)\1$/, '$2');

const parsePathLiteral = (text) => {
  if (!text) return null;
  const t = text.trim();
  if (/^'[^']*'$/.test(t) || /^"[^"]*"$/.test(t)) return t.slice(1, -1);
  if (/^`[^`]*`$/.test(t) && !t.includes('${')) return t.slice(1, -1);
  return null;
};

const joinPaths = (...parts) => {
  const joined = parts
    .filter((part) => part !== undefined && part !== null && part !== '')
    .map((part) => String(part))
    .join('/');
  const normalized = `/${joined}`.replace(/\/+/g, '/').replace(/\/$/, '');
  return normalized || '/';
};

const dedupe = (items) => {
  const seen = new Set();
  return items.filter((item) => {
    const key = cleanInline(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/* ------------------------------------------------------------------ */
/* Imports / exports / comments                                        */
/* ------------------------------------------------------------------ */

const cleanComment = (text) =>
  String(text || '')
    .replace(/^\/\*\*?/, '')
    .replace(/\*\/$/, '')
    .split('\n')
    .map((line) => line.replace(/^\s*\*\s?/, '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();

const extractLeadingComment = (src) => {
  const clean = src.replace(/^\uFEFF/, '');
  const match = clean.match(
    /^(?:\s*\/\*\*([\s\S]*?)\*\/|\s*\/\*([\s\S]*?)\*\/|\s*((?:\/\/[^\n]*\n?)+))/
  );
  if (!match) return '';
  if (match[1] !== undefined) return cleanComment(`/**${match[1]}*/`);
  if (match[2] !== undefined) return cleanComment(`/*${match[2]}*/`);
  return match[3]
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/\s?/, '').trim())
    .filter((line) => line && !/^eslint|^prettier|^@ts-/i.test(line))
    .join(' ');
};

const docAbove = (src, index) => {
  const before = src.slice(0, index);

  // Nearest block comment, but only when nothing except whitespace follows it
  // before the declaration. Using string offsets avoids the regex pitfall of
  // matching from the first `/**` in the file all the way to the last `*/`.
  const close = before.lastIndexOf('*/');
  if (close >= 0 && /^\s*$/.test(before.slice(close + 2))) {
    const open = before.lastIndexOf('/**', close);
    if (open >= 0) return cleanComment(before.slice(open, close + 2));
  }

  const lineRun = before.match(/((?:^|\n)\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*)\s*$/);
  if (lineRun) {
    return lineRun[1]
      .split('\n')
      .map((line) => line.replace(/^\s*\/\/\s?/, '').trim())
      .filter((line) => line && !/^eslint|^prettier|^@ts-/i.test(line))
      .join(' ');
  }
  return '';
};

const parseImports = (src) => {
  const masked = maskComments(src);
  const map = new Map();
  const re = /import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let match;

  while ((match = re.exec(masked))) {
    const clause = match[1].trim();
    const source = match[2];

    if (!clause.startsWith('{') && !clause.startsWith('*')) {
      const defaultMatch = clause.match(/^([A-Za-z_$][\w$]*)/);
      if (defaultMatch) {
        map.set(defaultMatch[1], { source, imported: 'default', kind: 'default' });
      }
    }

    const namedMatch = clause.match(/\{([\s\S]*?)\}/);
    if (namedMatch) {
      for (const part of splitTopLevel(namedMatch[1], ',')) {
        const token = part.trim();
        if (!token) continue;
        const pieces = token.split(/\s+as\s+/);
        const imported = pieces[0].trim();
        const local = (pieces[1] || pieces[0]).trim();
        if (local) map.set(local, { source, imported, kind: 'named' });
      }
    }

    const namespaceMatch = clause.match(/\*\s+as\s+([A-Za-z_$][\w$]*)/);
    if (namespaceMatch) {
      map.set(namespaceMatch[1], { source, imported: '*', kind: 'namespace' });
    }
  }

  return map;
};

const resolveImport = (fromFile, source) => {
  if (!source.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), source);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
  for (const candidate of candidates) {
    if (exists(candidate) && fs.statSync(candidate).isFile()) return path.normalize(candidate);
  }
  return null;
};

const extractExports = (src) => {
  const masked = maskComments(src);
  const found = [];
  const seen = new Set();

  const add = (name, index, kind) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    found.push({ name, index, kind, description: docAbove(src, index) });
  };

  let match;
  const valueRe = /export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g;
  while ((match = valueRe.exec(masked))) add(match[1], match.index, 'value');

  const fnRe = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/g;
  while ((match = fnRe.exec(masked))) add(match[1], match.index, 'function');

  const classRe = /export\s+class\s+([A-Za-z_$][\w$]*)/g;
  while ((match = classRe.exec(masked))) add(match[1], match.index, 'class');

  const defaultRe = /export\s+default\s+([A-Za-z_$][\w$.]*)/g;
  while ((match = defaultRe.exec(masked))) add(`default:${match[1]}`, match.index, 'default');

  const namedRe = /export\s*\{([\s\S]*?)\}/g;
  while ((match = namedRe.exec(masked))) {
    for (const part of splitTopLevel(match[1], ',')) {
      const token = part.trim();
      if (!token) continue;
      const pieces = token.split(/\s+as\s+/);
      const name = (pieces[1] || pieces[0]).trim();
      add(name, match.index, 're-export');
    }
  }

  return found.sort((a, b) => a.index - b.index);
};

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

const routerCache = new Map();
const routerSourceCache = new Map();
const isRouterSource = (file) => {
  if (routerSourceCache.has(file)) return routerSourceCache.get(file);
  let result = false;
  try {
    const src = read(file);
    result = /express\.Router\s*\(/.test(src) || /\bRouter\s*\(/.test(src);
  } catch {
    result = false;
  }
  routerSourceCache.set(file, result);
  return result;
};

const shortenHandler = (text, max = 64) => {
  const clean = cleanInline(text);
  if (clean.length <= max) return clean;
  const head = clean.slice(0, max);
  const openParen = head.indexOf('(');
  if (openParen > 0) return `${head.slice(0, openParen)}()`;
  return `${head.slice(0, max - 1)}…`;
};

const buildEndpoint = (
  method,
  routePath,
  handlerArgs,
  file,
  imports,
  globalMiddleware
) => {
  const handlers = handlerArgs.map((item) => cleanInline(item)).filter(Boolean);
  const last = handlers[handlers.length - 1] || '';
  const explicitMiddleware = handlers.slice(0, -1);

  let handler = last;
  let controllerFile = null;

  if (/=>|^function\b|^async\b/.test(last)) {
    handler = '<inline handler>';
  } else if (last.includes('.')) {
    const [base, ...rest] = last.split('.');
    handler = shortenHandler(rest.join('.') || base);
    const imp = imports.get(base);
    const target = imp ? resolveImport(file, imp.source) : null;
    if (target) controllerFile = rel(target);
  } else if (isSimpleName(last)) {
    const imp = imports.get(last);
    const target = imp ? resolveImport(file, imp.source) : null;
    if (target) controllerFile = rel(target);
  }

  const middleware = dedupe([...globalMiddleware, ...explicitMiddleware]);

  return {
    method,
    path: routePath,
    middleware,
    handler: handler || '—',
    controllerFile,
    routerFile: rel(file),
  };
};

const parseRouteFile = (file) => {
  if (routerCache.has(file)) return routerCache.get(file);

  const src = read(file);
  const masked = maskComments(src);
  const imports = parseImports(src);
  const resolveLocal = (name) => {
    const imp = imports.get(name);
    return imp ? resolveImport(file, imp.source) : null;
  };

  const events = [];
  const callRe = /\brouter\s*\.\s*(get|post|put|patch|delete|options|head|all|use|route)\s*\(/g;
  let match;

  while ((match = callRe.exec(masked))) {
    const method = match[1].toLowerCase();
    const openIdx = match.index + match[0].length - 1;
    const paren = readBalanced(src, openIdx);
    events.push({
      index: match.index,
      method,
      args: splitTopLevel(paren.slice(1, -1), ','),
      end: openIdx + paren.length,
    });
  }

  events.sort((a, b) => a.index - b.index);

  const endpoints = [];
  const nested = [];
  const globalMiddleware = [];

  for (const event of events) {
    const first = event.args[0] ? event.args[0].trim() : '';
    const pathLiteral = parsePathLiteral(first);

    if (event.method === 'route') {
      if (pathLiteral === null) continue;
      let cursor = event.end;
      while (cursor < masked.length) {
        const rest = masked.slice(cursor);
        const chain = rest.match(/^\s*\.\s*(get|post|put|patch|delete|options|head|all)\s*\(/);
        if (!chain) break;
        const openIdx = cursor + chain[0].length - 1;
        const paren = readBalanced(src, openIdx);
        const args = splitTopLevel(paren.slice(1, -1), ',');
        endpoints.push(
          buildEndpoint(chain[1].toUpperCase(), pathLiteral, args, file, imports, globalMiddleware)
        );
        cursor = openIdx + paren.length;
      }
      continue;
    }

    if (event.method === 'use') {
      if (pathLiteral === null) {
        for (const arg of event.args) {
          const token = arg.trim();
          if (isSimpleName(token)) globalMiddleware.push(token);
        }
        continue;
      }

      const targetToken = event.args[1] ? event.args[1].trim() : '';
      const targetName = targetToken.split('.')[0];
      const targetFile = targetName ? resolveLocal(targetName) : null;

      if (targetToken && targetFile && isRouterSource(targetFile)) {
        nested.push({ path: pathLiteral, file: targetFile });
      } else if (event.args.length >= 2) {
        endpoints.push(
          buildEndpoint('USE', pathLiteral, event.args.slice(1), file, imports, globalMiddleware)
        );
      }
      continue;
    }

    if (pathLiteral === null) continue;
    endpoints.push(
      buildEndpoint(
        event.method.toUpperCase(),
        pathLiteral,
        event.args.slice(1),
        file,
        imports,
        globalMiddleware
      )
    );
  }

  const parsed = { file, endpoints, nested };
  routerCache.set(file, parsed);
  return parsed;
};

const parseAppMounts = (appFile) => {
  const src = read(appFile);
  const masked = maskComments(src);
  const imports = parseImports(src);
  const mounts = [];
  const direct = [];

  const callRe = /\bapp\s*\.\s*(get|post|put|patch|delete|use)\s*\(/g;
  let match;

  while ((match = callRe.exec(masked))) {
    const method = match[1].toLowerCase();
    const openIdx = match.index + match[0].length - 1;
    const paren = readBalanced(src, openIdx);
    const args = splitTopLevel(paren.slice(1, -1), ',');
    const prefix = parsePathLiteral(args[0]);

    if (method === 'use') {
      if (prefix === null) continue;

      let routerVar = null;
      for (let i = args.length - 1; i >= 1; i -= 1) {
        const token = args[i].trim();
        if (isSimpleName(token) && imports.has(token)) {
          routerVar = token;
          break;
        }
      }
      if (!routerVar) continue;

      const imp = imports.get(routerVar);
      const target = resolveImport(appFile, imp.source);
      if (!target || !isRouterSource(target)) continue;

      mounts.push({ prefix, file: target, variable: routerVar });
    } else if (prefix !== null) {
      const handlers = args.slice(1).map((item) => cleanInline(item)).filter(Boolean);
      direct.push({
        method: method.toUpperCase(),
        path: prefix,
        handler: handlers[handlers.length - 1] || '—',
        middleware: handlers.slice(0, -1),
      });
    }
  }

  return { mounts, direct };
};

const expandRouter = (file, prefix, stack, results, mountPrefix) => {
  if (stack.has(file)) return;
  stack.add(file);

  const parsed = parseRouteFile(file);
  for (const endpoint of parsed.endpoints) {
    results.push({
      ...endpoint,
      path: joinPaths(prefix, endpoint.path),
      mounted: true,
      mountPrefix,
    });
  }
  for (const child of parsed.nested) {
    expandRouter(
      child.file,
      joinPaths(prefix, child.path),
      stack,
      results,
      mountPrefix
    );
  }

  stack.delete(file);
};

/* ------------------------------------------------------------------ */
/* Models                                                              */
/* ------------------------------------------------------------------ */

const summarizeType = (raw) => {
  let type = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!type) return 'Mixed';

  if (type.startsWith('[')) {
    const end = type.lastIndexOf(']');
    const inner = type.slice(1, end).trim();
    if (inner.startsWith('{')) {
      const innerType = inner.match(/(?:^|[,{]\s*)type\s*:\s*([^,}]+)/);
      if (innerType) return `Array<${summarizeType(innerType[1])}>`;
      return 'Array<Object>';
    }
    return `Array<${summarizeType(inner)}>`;
  }
  if (/^(mongoose\.)?Schema\.Types\./.test(type)) return type.split('.').pop();
  if (/^[A-Za-z_$][\w$]*$/.test(type)) return type;
  if (type.startsWith('{')) return 'Object';
  return type.length > 48 ? `${type.slice(0, 45)}...` : type;
};

const summarizeEnum = (raw) => {
  const text = String(raw || '').trim();
  if (!text.startsWith('[')) return text.slice(0, 48);
  const values = splitTopLevel(text.slice(1, text.lastIndexOf(']')), ',')
    .map((item) => stripQuotes(item.trim()))
    .filter(Boolean);
  return values.join(' | ');
};

const describeField = (name, value) => {
  let body = value;
  let props = new Map();

  if (value.startsWith('{')) {
    const brace = readBalanced(value, 0);
    if (brace) body = brace.slice(1, -1);
  }

  if (body && (value.startsWith('{') || findTopLevelColon(body) >= 0)) {
    for (const chunk of splitTopLevel(body, ',')) {
      const token = chunk.trim();
      if (!token) continue;
      const colon = findTopLevelColon(token);
      if (colon < 0) continue;
      const key = token.slice(0, colon).trim();
      const val = token.slice(colon + 1).trim();
      if (isSimpleName(key)) props.set(key, val);
    }
  }

  const rawType = props.get('type') || (value.startsWith('{') ? '' : value);
  const type = summarizeType(rawType);
  const ref = stripQuotes(props.get('ref') || '') || '-';
  const requiredRaw = props.get('required') || '';
  const required = /^(true\b|\[true\b)/.test(requiredRaw) ? 'yes' : '-';
  const defaultRaw = props.get('default');
  let defaultValue = '-';
  if (defaultRaw !== undefined) {
    const simplified = cleanInline(defaultRaw);
    if (/^\{\s*\}$/.test(simplified)) defaultValue = '{}';
    else if (/^\[\s*\]$/.test(simplified)) defaultValue = '[]';
    else if (/^[{[(]/.test(simplified)) defaultValue = '…';
    else defaultValue = stripQuotes(simplified).slice(0, 32) || '—';
  }

  const notes = [];
  if (ref !== '-') notes.push(`ref: ${ref}`);
  const enumRaw = props.get('enum');
  if (enumRaw) notes.push(`enum: ${summarizeEnum(enumRaw)}`);
  if (/^true\b/.test(props.get('unique') || '')) notes.push('unique');
  if (/^true\b/.test(props.get('index') || '')) notes.push('indexed');

  return { name, type, required, default: defaultValue, notes: notes.join('; ') };
};

const parseSchemaFields = (schemaBody) => {
  const fields = [];
  for (const chunk of splitTopLevel(schemaBody, ',')) {
    const token = chunk.trim();
    if (!token || token.startsWith('//')) continue;
    const colon = findTopLevelColon(token);
    if (colon < 0) continue;

    let name = token.slice(0, colon).trim();
    name = name.replace(/^['"]|['"]$/g, '');
    if (!name) continue;

    const value = token.slice(colon + 1).trim();
    fields.push(describeField(name, value));
  }
  return fields;
};

const parseModels = () => {
  const models = [];

  for (const file of walk(SRC)) {
    const relative = rel(file);
    if (!relative.includes('/Modal/') && !relative.includes('/models/')) continue;

    const src = read(file);
    const masked = maskComments(src);

    const modelNames = [];
    const modelRe = /(?:mongoose\.)?model\s*\(\s*['"]([^'"]+)['"]/g;
    let modelMatch;
    while ((modelMatch = modelRe.exec(masked))) modelNames.push(modelMatch[1]);

    let schemaBody = null;
    const schemaRe = /new\s+(?:mongoose\.)?Schema\s*\(/g;
    const schemaMatch = schemaRe.exec(masked);
    if (schemaMatch) {
      const openIdx = schemaMatch.index + schemaMatch[0].length - 1;
      // Use the masked source so comments inside the schema are ignored while
      // bracket matching, then parse the raw (comment-free) body.
      const paren = readBalanced(masked, openIdx);
      const braceIdx = masked.indexOf('{', openIdx);
      if (braceIdx >= 0 && braceIdx < openIdx + paren.length) {
        const brace = readBalanced(masked, braceIdx);
        schemaBody = brace.slice(1, -1);
      }
    }

    if (modelNames.length === 0 && !schemaBody) continue;

    const fields = schemaBody ? parseSchemaFields(schemaBody) : [];

    const indexes = [];
    const indexRe = /\.\s*index\s*\(/g;
    let indexMatch;
    while ((indexMatch = indexRe.exec(masked))) {
      const openIdx = indexMatch.index + indexMatch[0].length - 1;
      const paren = readBalanced(src, openIdx);
      const args = splitTopLevel(paren.slice(1, -1), ',');
      const keys = cleanInline(args[0] || '');
      const options = cleanInline(args[1] || '');
      if (keys) indexes.push(options ? `${keys} ${options}` : keys);
    }

    const name =
      modelNames[0] ||
      path.basename(file, '.js').replace(/([a-z])([A-Z])/g, '$1 $2');

    models.push({
      name,
      file: relative,
      purpose:
        extractLeadingComment(src) ||
        `Mongoose schema for \`${name}\` (${fields.length} field${fields.length === 1 ? '' : 's'}).`,
      fields,
      indexes,
    });
  }

  return models.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file));
};

/* ------------------------------------------------------------------ */
/* Source inventory                                                    */
/* ------------------------------------------------------------------ */

const inferPurpose = (file, src) => {
  const comment = extractLeadingComment(src);
  if (comment) return comment;

  const relative = rel(file);
  if (/\/models\/index\.js$/.test(relative)) return 'Barrel file exporting Mongoose models.';
  if (relative.includes('/Route/')) return 'Express route definitions.';
  if (relative.includes('/Controller/')) return 'Request controller handlers.';
  if (relative.includes('/Modal/') || relative.includes('/models/')) return 'Mongoose model / schema.';
  if (relative.includes('/services/')) return 'Service layer.';
  if (relative.includes('/modules/')) return 'Feature module (routes/controller/service).';
  if (/\/Middlewares?\//.test(relative)) return 'Express middleware.';
  if (relative.includes('/Utils/')) return 'Utility helpers.';
  if (relative.includes('/Config/')) return 'Configuration.';
  if (relative.includes('/docs/')) return 'API documentation routes/assets.';
  if (relative.includes('/monitoring/')) return 'Monitoring and metrics.';
  if (relative.includes('/jobs/')) return 'Scheduled/background job.';
  if (relative.includes('/core/')) return 'Core infrastructure helper.';
  if (relative.includes('/providers/')) return 'External provider integration.';
  return 'Source file.';
};

const buildInventory = () =>
  walk(SRC)
    .map((file) => {
      const src = read(file);
      const exports = extractExports(src);
      return {
        file: rel(file),
        purpose: inferPurpose(file, src),
        exports,
        lines: src.split(/\r?\n/).length,
        hasHeader: Boolean(extractLeadingComment(src)),
      };
    })
    .sort((a, b) => a.file.localeCompare(b.file));

/* ------------------------------------------------------------------ */
/* Markdown helpers                                                    */
/* ------------------------------------------------------------------ */

const escapeCell = (value) =>
  String(value === undefined || value === null ? '' : value)
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();

const table = (headers, rows) => {
  if (rows.length === 0) return '_None._\n';
  const head = `| ${headers.map(escapeCell).join(' | ')} |`;
  const divider = `| ${headers.map(() => '---').join(' | ')} |`;
  const body = rows.map((row) => `| ${row.map(escapeCell).join(' | ')} |`).join('\n');
  return `${head}\n${divider}\n${body}\n`;
};

const anchor = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const code = (text) => `\`${text}\``;

/* ------------------------------------------------------------------ */
/* Doc builders                                                        */
/* ------------------------------------------------------------------ */

const HEADER = (title, description) =>
  `# ${title}\n\n> ${description}\n>\n> Auto-generated by \`scripts/generate-docs.js\`. Do not edit by hand — run \`npm run docs:sync\` instead.\n\n`;

const buildModelsDoc = (models) => {
  const lines = [HEADER('Models Reference', 'Mongoose schemas discovered in `src/Modal` and `src/models`.')];
  lines.push(`**${models.length}** model file(s).\n\n`);

  lines.push('## Index\n');
  for (const model of models) {
    lines.push(`- [${model.name}](#${anchor(model.name)}) — ${code(model.file)}`);
  }
  lines.push('');

  for (const model of models) {
    lines.push(`## ${model.name}\n`);
    lines.push(`- **File:** ${code(model.file)}`);
    lines.push(`- **Purpose:** ${model.purpose || '—'}`);
    lines.push(`- **Fields:** ${model.fields.length}\n`);

    lines.push(
      table(
        ['Field', 'Type', 'Required', 'Default', 'Notes'],
        model.fields.map((field) => [
          field.name,
          field.type,
          field.required,
          field.default,
          field.notes || '',
        ])
      )
    );

    lines.push('**Indexes**\n');
    if (model.indexes.length === 0) lines.push('_No explicit indexes._\n');
    else for (const index of model.indexes) lines.push(`- ${code(index)}`);
    lines.push('');
  }

  return lines.join('\n');
};

const buildRoutesDoc = (endpoints, direct, mounts, unmounted) => {
  const lines = [HEADER('Routes Reference', 'Express mounts, routes and their controller handlers.')];
  lines.push(`**${mounts.length}** mounted router(s), **${endpoints.length}** route(s).\n\n`);

  const groups = new Map();
  for (const endpoint of endpoints) {
    const key = endpoint.mountPrefix || endpoint.routerFile;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(endpoint);
  }

  lines.push('## Mounted Routers\n');
  for (const [prefix, items] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`### ${code(prefix)}\n`);
    const files = [...new Set(items.map((item) => item.routerFile))];
    for (const file of files) lines.push(`- Router: ${code(file)}`);
    lines.push('');
    lines.push(
      table(
        ['Method', 'Path', 'Middleware', 'Handler', 'Controller'],
        items
          .slice()
          .sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method))
          .map((item) => [
            item.method,
            code(item.path),
            item.middleware.join(', ') || '—',
            item.handler,
            item.controllerFile ? code(item.controllerFile) : '—',
          ])
      )
    );
    lines.push('');
  }

  lines.push('## App-level Endpoints\n');
  lines.push(
    table(
      ['Method', 'Path', 'Middleware', 'Handler'],
      direct.map((item) => [
        item.method,
        code(item.path),
        item.middleware.join(', ') || '—',
        item.handler,
      ])
    )
  );
  lines.push('');

  if (unmounted.length > 0) {
    lines.push('## Unmounted Route Files\n');
    lines.push(
      '_These files define routes but are not mounted in `src/app.js` (or are only mounted from another router)._'
    );
    lines.push('');
    for (const item of unmounted) {
      lines.push(`### ${code(item.file)}\n`);
      lines.push(
        table(
          ['Method', 'Path', 'Middleware', 'Handler'],
          item.endpoints.map((endpoint) => [
            endpoint.method,
            code(endpoint.path),
            endpoint.middleware.join(', ') || '—',
            endpoint.handler,
          ])
        )
      );
      lines.push('');
    }
  }

  return lines.join('\n');
};

const buildControllersDoc = (inventory, endpoints) => {
  const usage = new Map();
  for (const endpoint of endpoints) {
    if (!endpoint.controllerFile) continue;
    const key = `${endpoint.controllerFile}#${endpoint.handler}`;
    usage.set(key, (usage.get(key) || 0) + 1);
  }

  const controllers = inventory.filter((file) =>
    file.file.includes('/Controller/') || file.file.includes('/modules/') || file.file.includes('/providers/')
  );

  const lines = [HEADER('Controllers Reference', 'Exported request handlers and their route usage.')];
  lines.push(`**${controllers.length}** controller/module file(s).\n\n`);

  const groups = new Map();
  for (const controller of controllers) {
    const folder = controller.file.split('/').slice(0, -1).join('/') || 'src';
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(controller);
  }

  for (const [folder, files] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${folder}\n`);
    for (const file of files) {
      lines.push(`### ${code(file.file)}\n`);
      lines.push(`- **Purpose:** ${file.purpose}`);
      lines.push(`- **Exports:** ${file.exports.length}\n`);
      lines.push(
        table(
          ['Export', 'Kind', 'Description', 'Route usages'],
          file.exports.map((item) => [
            item.name,
            item.kind,
            item.description || '—',
            usage.get(`${file.file}#${item.name}`) || 0,
          ])
        )
      );
      lines.push('');
    }
  }

  return lines.join('\n');
};

const buildServicesDoc = (inventory) => {
  const services = inventory.filter(
    (file) => file.file.includes('/services/') || file.file.includes('/modules/') || file.file.includes('/core/')
  );

  const lines = [HEADER('Services & Modules Reference', 'Exported services, helpers and feature modules.')];
  lines.push(`**${services.length}** service/module file(s).\n\n`);

  const groups = new Map();
  for (const service of services) {
    const parts = service.file.split('/');
    const folder = parts.length > 2 ? parts.slice(0, 2).join('/') : 'src';
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(service);
  }

  for (const [folder, files] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`## ${folder}\n`);
    for (const file of files) {
      lines.push(`### ${code(file.file)}\n`);
      lines.push(`- **Purpose:** ${file.purpose}`);
      lines.push(`- **Exports:** ${file.exports.map((item) => item.name).join(', ') || '—'}\n`);
    }
  }

  return lines.join('\n');
};

const buildFilesDoc = (inventory) => {
  const lines = [HEADER('Source File Inventory', 'Every JavaScript file under `src/`.')];
  lines.push(`**${inventory.length}** file(s).\n\n`);
  lines.push(
    table(
      ['File', 'Purpose', 'Exports', 'Lines'],
      inventory.map((file) => [
        code(file.file),
        file.purpose,
        file.exports.map((item) => item.name).join(', ') || '—',
        file.lines,
      ])
    )
  );
  return lines.join('\n');
};

const buildGapsDoc = (inventory, endpoints, models) => {
  const lines = [HEADER('Documentation Gaps', 'Files and handlers that still need a human description.')];

  const missingHeaders = inventory.filter((file) => !file.hasHeader);
  lines.push(`## Files without a header comment (${missingHeaders.length})\n`);
  if (missingHeaders.length === 0) lines.push('_Every source file has a header comment._\n');
  else {
    lines.push(
      table(
        ['File', 'Inferred purpose', 'Exports'],
        missingHeaders.map((file) => [
          code(file.file),
          file.purpose,
          file.exports.map((item) => item.name).join(', ') || '—',
        ])
      )
    );
  }

  const undocumentedControllers = [];
  for (const file of inventory) {
    if (!file.file.includes('/Controller/')) continue;
    for (const item of file.exports) {
      if (!item.description) undocumentedControllers.push([file.file, item.name]);
    }
  }
  lines.push(`\n## Controller exports without a JSDoc description (${undocumentedControllers.length})\n`);
  if (undocumentedControllers.length === 0) lines.push('_All controller exports are documented._\n');
  else {
    lines.push(
      table(
        ['File', 'Export'],
        undocumentedControllers.map(([file, name]) => [code(file), code(name)])
      )
    );
  }

  const inlineHandlers = endpoints.filter((endpoint) => endpoint.handler === '<inline handler>');
  lines.push(`\n## Routes with inline handlers (${inlineHandlers.length})\n`);
  if (inlineHandlers.length === 0) lines.push('_No inline route handlers._\n');
  else {
    lines.push(
      table(
        ['Method', 'Path', 'Router file'],
        inlineHandlers.map((endpoint) => [
          endpoint.method,
          code(endpoint.path),
          code(endpoint.routerFile),
        ])
      )
    );
  }

  const emptyModels = models.filter((model) => model.fields.length === 0);
  lines.push(`\n## Models without parsed fields (${emptyModels.length})\n`);
  if (emptyModels.length === 0) lines.push('_All models have parseable fields._\n');
  else {
    lines.push(
      table(
        ['Model', 'File'],
        emptyModels.map((model) => [model.name, code(model.file)])
      )
    );
  }

  return lines.join('\n');
};

const buildJson = (endpoints, direct, models, inventory) => {
  const payload = {
    generatedBy: 'scripts/generate-docs.js',
    counts: {
      endpoints: endpoints.length + direct.length,
      mountedRouters: new Set(endpoints.map((item) => item.mountPrefix)).size,
      models: models.length,
      files: inventory.length,
    },
    endpoints: [
      ...endpoints.map((item) => ({
        method: item.method,
        path: item.path,
        middleware: item.middleware,
        handler: item.handler,
        controllerFile: item.controllerFile,
        routerFile: item.routerFile,
        mountPrefix: item.mountPrefix,
        mounted: item.mounted,
      })),
      ...direct.map((item) => ({
        method: item.method,
        path: item.path,
        middleware: item.middleware,
        handler: item.handler,
        controllerFile: null,
        routerFile: 'src/app.js',
        mountPrefix: '',
        mounted: true,
      })),
    ].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
    models: models.map((model) => ({
      name: model.name,
      file: model.file,
      fields: model.fields,
      indexes: model.indexes,
    })),
    files: inventory.map((file) => ({
      file: file.file,
      purpose: file.purpose,
      exports: file.exports.map((item) => item.name),
      hasHeader: file.hasHeader,
    })),
  };

  return `${JSON.stringify(payload, null, 2)}\n`;
};

const buildGeneratedReadme = (counts) =>
  [
    HEADER('Generated Code Reference', 'Auto-generated reference for models, routes, controllers and files.'),
    '## Documents\n',
    `- [Models Reference](./MODELS.md) — **${counts.models}** model file(s)`,
    `- [Routes Reference](./ROUTES.md) — **${counts.endpoints}** endpoint(s)`,
    `- [Controllers Reference](./CONTROLLERS.md) — **${counts.controllers}** controller/module file(s)`,
    `- [Services & Modules](./SERVICES.md) — **${counts.services}** service/module file(s)`,
    `- [Source File Inventory](./FILES.md) — **${counts.files}** file(s)`,
    `- [Documentation Gaps](./DOCS_GAPS.md) — what still needs a human description`,
    `- [api-endpoints.json](./api-endpoints.json) — machine-readable inventory\n`,
    '## Regenerate\n',
    '```bash',
    'npm run docs:sync      # write/refresh docs/generated',
    'npm run docs:check     # CI: fail if docs are stale',
    'npm run docs:fix-headers  # add header comments to files missing one',
    '```\n',
    '_Do not edit files in this folder by hand._\n',
  ].join('\n');

const README_START = '<!-- AUTO-DOCS:START -->';
const README_END = '<!-- AUTO-DOCS:END -->';

const buildReadmeBlock = (counts) =>
  [
    README_START,
    '',
    '## 🧾 Generated Code Reference',
    '',
    'Auto-generated from the source tree. Re-run `npm run docs:sync` after changes.',
    '',
    `- [Models Reference](generated/MODELS.md) — ${counts.models} model file(s)`,
    `- [Routes Reference](generated/ROUTES.md) — ${counts.endpoints} endpoint(s)`,
    `- [Controllers Reference](generated/CONTROLLERS.md) — ${counts.controllers} controller/module file(s)`,
    `- [Services & Modules](generated/SERVICES.md) — ${counts.services} service/module file(s)`,
    `- [Source File Inventory](generated/FILES.md) — ${counts.files} file(s)`,
    `- [Documentation Gaps](generated/DOCS_GAPS.md)`,
    `- [api-endpoints.json](generated/api-endpoints.json)`,
    '',
    README_END,
  ].join('\n');

const applyReadmeBlock = (content) => {
  const block = buildReadmeBlock(COUNTS);
  const start = content.indexOf(README_START);
  const end = content.indexOf(README_END);
  if (start >= 0 && end >= 0 && end > start) {
    return `${content.slice(0, start)}${block}${content.slice(end + README_END.length)}`;
  }
  return `${content.replace(/\s*$/, '')}\n\n${block}\n`;
};

/* ------------------------------------------------------------------ */
/* Header fixer                                                        */
/* ------------------------------------------------------------------ */

const fixHeaders = () => {
  let changed = 0;
  for (const file of walk(SRC)) {
    const src = read(file);
    if (extractLeadingComment(src)) continue;
    if (src.startsWith('#!')) continue;

    const purpose = inferPurpose(file, src);
    const header = `/**\n * ${rel(file)}\n *\n * Purpose: ${purpose}\n */\n\n`;
    const bom = src.startsWith('\uFEFF') ? '\uFEFF' : '';
    writeFile(file, `${bom}${header}${src.slice(bom.length)}`);
    changed += 1;
  }
  console.log(`Added header comments to ${changed} file(s).`);
};

/* ------------------------------------------------------------------ */
/* Main                                                                */
/* ------------------------------------------------------------------ */

let COUNTS = {
  endpoints: 0,
  models: 0,
  controllers: 0,
  services: 0,
  files: 0,
};

const buildAll = () => {
  const appFile = path.join(SRC, 'app.js');
  const { mounts, direct } = parseAppMounts(appFile);

  const mountedFiles = new Set(mounts.map((mount) => mount.file));
  const endpoints = [];
  const stack = new Set();

  for (const mount of mounts) {
    expandRouter(mount.file, mount.prefix, stack, endpoints, mount.prefix);
  }

  const allRouterFiles = walk(SRC).filter(
    (file) =>
      (file.includes('/Route/') || file.includes('/modules/') || file.includes('/docs/')) &&
      isRouterSource(file)
  );

  const unmounted = allRouterFiles
    .filter((file) => !mountedFiles.has(file))
    .map((file) => {
      const parsed = parseRouteFile(file);
      return { file: rel(file), endpoints: parsed.endpoints };
    });

  const models = parseModels();
  const inventory = buildInventory();

  const controllers = inventory.filter(
    (file) => file.file.includes('/Controller/') || file.file.includes('/modules/') || file.file.includes('/providers/')
  );
  const services = inventory.filter(
    (file) => file.file.includes('/services/') || file.file.includes('/modules/') || file.file.includes('/core/')
  );

  COUNTS = {
    endpoints: endpoints.length + direct.length,
    models: models.length,
    controllers: controllers.length,
    services: services.length,
    files: inventory.length,
  };

  const outputs = new Map();

  if (shouldBuild('models')) outputs.set(path.join(OUT, 'MODELS.md'), buildModelsDoc(models));
  if (shouldBuild('routes')) outputs.set(path.join(OUT, 'ROUTES.md'), buildRoutesDoc(endpoints, direct, mounts, unmounted));
  if (shouldBuild('controllers')) outputs.set(path.join(OUT, 'CONTROLLERS.md'), buildControllersDoc(inventory, endpoints));
  if (shouldBuild('services')) outputs.set(path.join(OUT, 'SERVICES.md'), buildServicesDoc(inventory));
  if (shouldBuild('files')) outputs.set(path.join(OUT, 'FILES.md'), buildFilesDoc(inventory));
  if (shouldBuild('gaps')) outputs.set(path.join(OUT, 'DOCS_GAPS.md'), buildGapsDoc(inventory, endpoints, models));
  if (shouldBuild('json')) outputs.set(path.join(OUT, 'api-endpoints.json'), buildJson(endpoints, direct, models, inventory));

  const countsForReadme = {
    ...COUNTS,
    endpoints: COUNTS.endpoints,
  };
  if (shouldBuild('index')) outputs.set(path.join(OUT, 'README.md'), buildGeneratedReadme(countsForReadme));

  const docsReadme = path.join(DOCS, 'README.md');
  if (shouldBuild('index')) {
    const existing = exists(docsReadme) ? read(docsReadme) : '# Documentation\n';
    const previousCounts = COUNTS;
    COUNTS = countsForReadme;
    outputs.set(docsReadme, applyReadmeBlock(existing));
    COUNTS = previousCounts;
  }

  return { outputs, endpoints, direct, models, inventory, mounts, unmounted };
};

const main = () => {
  if (FIX_HEADERS) fixHeaders();

  const { outputs } = buildAll();

  if (CHECK) {
    const normalize = (text) => (text === null ? null : text.replace(/\r\n/g, '\n'));
    const stale = [];
    for (const [file, content] of outputs) {
      const current = exists(file) ? normalize(read(file)) : null;
      if (current !== normalize(content)) stale.push(rel(file));
    }

    if (stale.length > 0) {
      console.error('Documentation is out of date. Run `npm run docs:sync`.');
      for (const file of stale) console.error(`  - ${file}`);
      process.exit(1);
    }

    console.log(`Documentation is up to date (${outputs.size} file(s) checked).`);
    return;
  }

  for (const [file, content] of outputs) writeFile(file, content);
  console.log(
    `Docs synced: ${COUNTS.endpoints} endpoints, ${COUNTS.models} models, ` +
      `${COUNTS.controllers} controllers, ${COUNTS.services} services, ${COUNTS.files} files.`
  );
  console.log(`Generated ${outputs.size} file(s) under docs/generated/.`);
};

main();
