import * as fs from 'node:fs';
import * as path from 'node:path';
import { isExcluded } from './exclude.js';

export type QueryKind = 'AUDITED' | 'BUILDER' | 'INLINE' | 'DYNAMIC';

export type ApexImport = { component: string; className: string; methodName: string };

export type FoundQuery = {
  kind: QueryKind;
  className: string;
  methodName: string;
  line: number;
  snippet: string;
  fixable: boolean;
  fixed: boolean;
  suggestion?: string;
};

export type ScannedMethod = {
  className: string;
  methodName: string;
  components: string[];
  filePath?: string;
  queries: FoundQuery[];
  /** Methods of the same class reached from this method, one level deep */
  followed: string[];
  /** Calls into other classes in the project, which the scan does not follow */
  notFollowed: string[];
  problem?: string;
};

export type SoqlScanSummary = {
  methods: number;
  queries: number;
  audited: number;
  fixable: number;
  fixed: number;
  byHand: number;
};

export type SoqlScanResult = {
  methods: ScannedMethod[];
  summary: SoqlScanSummary;
  modifiedFiles: string[];
};

export type SoqlScanOptions = {
  sourcepath: string;
  exclude?: string;
  fix?: boolean;
};

type MethodRange = { name: string; nameIndex: number; bodyStart: number; bodyEnd: number };
type Edit = { start: number; end: number; text: string };

const DECLARATION_KEYWORDS: ReadonlySet<string> = new Set([
  'if',
  'for',
  'while',
  'catch',
  'switch',
  'return',
  'new',
  'else',
  'do',
  'try',
  'finally',
  'when',
  'throw',
]);

const AUDITED_PATTERN = /\brflib_GovSOQL\s*\.\s*of\s*\(/gi;
const BUILDER_PATTERN = /\brflib_SOQL\s*\.\s*of\s*\(/gi;
const DYNAMIC_PATTERN = /\bDatabase\s*\.\s*(?:query|queryWithBinds|countQuery|countQueryWithBinds)\s*\(/gi;
const INLINE_PATTERN = /\[\s*(?:SELECT|FIND)\b/gi;
const BUILDER_VARIABLE_PATTERN = /\brflib_SOQL(\s+)([A-Za-z_]\w*)\s*(?=[=;])/gi;
const APEX_IMPORT_PATTERN = /import\s+\w+\s+from\s+['"]@salesforce\/apex\/(?:(\w+)\.)?(\w+)\.(\w+)['"]/g;

/**
 * Returns the code with comments and string literals replaced by spaces.
 * The result has the same length and line breaks, so positions map back to the original.
 */
export function maskApex(code: string): string {
  const out = code.split('');
  let i = 0;
  while (i < code.length) {
    const char = code[i];
    const next = code[i + 1];
    if (char === '/' && next === '/') {
      while (i < code.length && code[i] !== '\n') out[i++] = ' ';
    } else if (char === '/' && next === '*') {
      out[i++] = ' ';
      out[i++] = ' ';
      while (i < code.length && !(code[i] === '*' && code[i + 1] === '/')) {
        if (code[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < code.length) {
        out[i++] = ' ';
        out[i++] = ' ';
      }
    } else if (char === "'") {
      i++;
      while (i < code.length && code[i] !== "'" && code[i] !== '\n') {
        if (code[i] === '\\') out[i++] = ' ';
        if (i < code.length) out[i++] = ' ';
      }
      i++;
    } else {
      i++;
    }
  }
  return out.join('');
}

/** Finds the index of the bracket that closes the one at openIndex, in masked code. */
export function findClosing(masked: string, openIndex: number): number {
  const open = masked[openIndex];
  const close = open === '{' ? '}' : open === '[' ? ']' : ')';
  let depth = 0;
  for (let i = openIndex; i < masked.length; i++) {
    if (masked[i] === open) depth++;
    else if (masked[i] === close) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Finds the methods and constructors declared in an Apex class, by lowercase name. */
export function findMethods(masked: string): Map<string, MethodRange[]> {
  const methods = new Map<string, MethodRange[]>();
  const declaration = /\b([A-Za-z_]\w*)\s*\(([^()]*)\)\s*(?:throws\s+[\w.\s,]+)?\{/g;
  let match: RegExpExecArray | null;
  while ((match = declaration.exec(masked)) !== null) {
    const name = match[1];
    if (DECLARATION_KEYWORDS.has(name.toLowerCase())) continue;
    // A declaration has a return type or modifier before its name, never a dot or an operator.
    const before = masked.slice(0, match.index).trimEnd();
    const previous = before[before.length - 1];
    if (previous === undefined || !/[\w>\]]/.test(previous)) continue;
    const previousWord = /([A-Za-z_]\w*)$/.exec(before)?.[1]?.toLowerCase();
    if (previousWord && DECLARATION_KEYWORDS.has(previousWord)) continue;

    const bodyStart = match.index + match[0].length - 1;
    const bodyEnd = findClosing(masked, bodyStart);
    if (bodyEnd < 0) continue;
    const key = name.toLowerCase();
    methods.set(key, [...(methods.get(key) ?? []), { name, nameIndex: match.index, bodyStart, bodyEnd }]);
  }
  return methods;
}

/** Lists the Apex methods an LWC JavaScript file imports. */
export function findApexImports(js: string, component: string): ApexImport[] {
  const imports: ApexImport[] = [];
  APEX_IMPORT_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = APEX_IMPORT_PATTERN.exec(js)) !== null) {
    imports.push({ component, className: match[2], methodName: match[3] });
  }
  return imports;
}

const lineOf = (code: string, index: number): number => code.slice(0, index).split('\n').length;

const snippetOf = (code: string, start: number, end: number): string => {
  const text = code.slice(start, end).replace(/\s+/g, ' ').trim();
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
};

/**
 * Suggests a builder version of a simple inline query: one object, plain fields,
 * an optional single bind condition, ORDER BY and LIMIT. Returns undefined for anything else.
 */
export function suggestBuilder(inlineQuery: string): string | undefined {
  const soql = inlineQuery
    .replace(/^\[|\]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  const match =
    /^SELECT (.+?) FROM (\w+)(?: WHERE (\w+) = :\s*([\w.]+))?(?: ORDER BY (\w+)(?: (ASC|DESC))?)?(?: LIMIT (\d+|:\s*\w+))?$/i.exec(
      soql
    );
  if (!match) return undefined;
  const [, fieldList, objectName, whereField, bindName, orderField, direction, limit] = match;
  const fields = fieldList.split(',').map((field) => field.trim());
  if (fields.some((field) => !/^\w+$/.test(field))) return undefined;

  const fieldTokens = fields.map((field) => `${objectName}.${field}`);
  const withPart =
    fieldTokens.length <= 5
      ? `.with(${fieldTokens.join(', ')})`
      : `.with(new List<SObjectField>{ ${fieldTokens.join(', ')} })`;
  let builder = `rflib_GovSOQL.of(${objectName}.SObjectType)${withPart}`;
  if (whereField) builder += `.whereAre(rflib_SOQL.Filter.with(${objectName}.${whereField}).equal(${bindName}))`;
  if (orderField)
    builder += `.orderBy(${objectName}.${orderField})${direction?.toUpperCase() === 'DESC' ? '.sortDesc()' : ''}`;
  if (limit) builder += `.setLimit(${limit.replace(/^:\s*/, '')})`;
  return `${builder}.toList()`;
}

/** Finds the queries in the given ranges of a class, and the edits that swap builder queries to the audited wrapper. */
function scanRanges(
  code: string,
  masked: string,
  className: string,
  ranges: Array<{ methodName: string; range: MethodRange }>,
  fix: boolean
): { queries: FoundQuery[]; edits: Edit[] } {
  const queries: FoundQuery[] = [];
  const edits: Edit[] = [];
  const add = (pattern: RegExp, kind: QueryKind, methodName: string, range: MethodRange): void => {
    const regex = new RegExp(pattern.source, pattern.flags);
    regex.lastIndex = range.bodyStart;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(masked)) !== null && match.index < range.bodyEnd) {
      let end = match.index + match[0].length;
      if (kind === 'INLINE') {
        const closing = findClosing(masked, match.index);
        end = closing < 0 ? end : closing + 1;
      } else {
        const closing = findClosing(masked, end - 1);
        end = closing < 0 ? end : closing + 1;
      }
      const query: FoundQuery = {
        kind,
        className,
        methodName,
        line: lineOf(code, match.index),
        snippet: snippetOf(code, match.index, end),
        fixable: kind === 'BUILDER',
        fixed: false,
      };
      if (kind === 'INLINE') {
        query.suggestion = suggestBuilder(code.slice(match.index, end));
      }
      if (kind === 'BUILDER' && fix) {
        const nameStart = match.index;
        edits.push({ start: nameStart, end: nameStart + 'rflib_SOQL'.length, text: 'rflib_GovSOQL' });
        query.fixed = true;
      }
      queries.push(query);
    }
  };

  for (const { methodName, range } of ranges) {
    add(AUDITED_PATTERN, 'AUDITED', methodName, range);
    add(BUILDER_PATTERN, 'BUILDER', methodName, range);
    add(DYNAMIC_PATTERN, 'DYNAMIC', methodName, range);
    add(INLINE_PATTERN, 'INLINE', methodName, range);

    if (fix && queries.some((query) => query.fixed && query.methodName === methodName)) {
      // The wrapper returns rflib_SOQL.Queryable, so variables typed as the plain builder are retyped.
      const regex = new RegExp(BUILDER_VARIABLE_PATTERN.source, BUILDER_VARIABLE_PATTERN.flags);
      regex.lastIndex = range.bodyStart;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(masked)) !== null && match.index < range.bodyEnd) {
        const typeEnd = match.index + 'rflib_SOQL'.length;
        edits.push({ start: match.index, end: typeEnd, text: 'rflib_SOQL.Queryable' });
      }
    }
  }
  queries.sort((a, b) => a.line - b.line);
  return { queries, edits };
}

/** Applies edits to code, latest first, skipping duplicates. */
export function applyEdits(code: string, edits: Edit[]): string {
  const unique = [...new Map(edits.map((edit) => [`${edit.start}:${edit.end}`, edit])).values()];
  unique.sort((a, b) => b.start - a.start);
  let result = code;
  for (const edit of unique) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}

/** Lists the methods of the same class that a method body calls, and calls into other project classes. */
function findCalls(
  masked: string,
  range: MethodRange,
  ownMethods: Map<string, MethodRange[]>,
  projectClasses: Set<string>,
  className: string
): { sameClass: string[]; otherClasses: string[] } {
  const sameClass = new Set<string>();
  const otherClasses = new Set<string>();
  const body = masked.slice(range.bodyStart + 1, range.bodyEnd);
  const call = /(\.\s*)?\b([A-Za-z_]\w*)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = call.exec(body)) !== null) {
    const name = match[2].toLowerCase();
    const before = body.slice(0, match.index).trimEnd();
    if (match[1]) {
      const owner = /([A-Za-z_]\w*)\s*$/.exec(before)?.[1];
      if (owner?.toLowerCase() === 'this' && ownMethods.has(name)) sameClass.add(name);
      else if (
        owner &&
        owner.toLowerCase() !== className.toLowerCase() &&
        projectClasses.has(owner.toLowerCase()) &&
        !owner.toLowerCase().startsWith('rflib_')
      ) {
        otherClasses.add(`${owner}.${match[2]}`);
      } else if (owner?.toLowerCase() === className.toLowerCase() && ownMethods.has(name)) sameClass.add(name);
      continue;
    }
    if (/\bnew$/i.test(before)) continue;
    if (ownMethods.has(name) && name !== range.name.toLowerCase()) sameClass.add(name);
  }
  return { sameClass: [...sameClass], otherClasses: [...otherClasses] };
}

/** Recursively lists files below a directory. */
async function listFiles(dirPath: string, exclude?: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const filePath = path.join(dirPath, entry.name);
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || isExcluded(filePath, exclude)) return [];
      return entry.isDirectory() ? listFiles(filePath, exclude) : [filePath];
    })
  );
  return nested.flat().sort();
}

const summarize = (methods: ScannedMethod[]): SoqlScanSummary => {
  const queries = methods.flatMap((method) => method.queries);
  return {
    methods: methods.length,
    queries: queries.length,
    audited: queries.filter((query) => query.kind === 'AUDITED').length,
    fixable: queries.filter((query) => query.fixable && !query.fixed).length,
    fixed: queries.filter((query) => query.fixed).length,
    byHand: queries.filter((query) => query.kind === 'INLINE' || query.kind === 'DYNAMIC').length,
  };
};

const isLwcSource = (filePath: string): boolean => {
  const parts = filePath.split(path.sep);
  return (
    filePath.endsWith('.js') && parts.includes('lwc') && !parts.includes('__tests__') && !filePath.endsWith('.test.js')
  );
};

/** Groups the Apex imports into one entry per class method, with every component that calls it. */
function groupByMethod(imports: ApexImport[]): Map<string, ScannedMethod> {
  const byMethod = new Map<string, ScannedMethod>();
  for (const entry of imports) {
    if (entry.className.toLowerCase().startsWith('rflib_')) continue;
    const key = `${entry.className.toLowerCase()}.${entry.methodName.toLowerCase()}`;
    const method = byMethod.get(key) ?? {
      className: entry.className,
      methodName: entry.methodName,
      components: [],
      queries: [],
      followed: [],
      notFollowed: [],
    };
    if (!method.components.includes(entry.component)) method.components.push(entry.component);
    byMethod.set(key, method);
  }
  return byMethod;
}

/** Returns the method's own ranges plus the same-class helpers it calls, and records what it followed. */
function collectRanges(
  method: ScannedMethod,
  own: MethodRange[],
  masked: string,
  methods: Map<string, MethodRange[]>,
  projectClasses: Set<string>
): Array<{ methodName: string; range: MethodRange }> {
  const ranges = own.map((range) => ({ methodName: range.name, range }));
  for (const range of own) {
    const calls = findCalls(masked, range, methods, projectClasses, method.className);
    const helpers = calls.sameClass.flatMap((name) => methods.get(name) ?? []);
    for (const helper of helpers) {
      if (ranges.some((entry) => entry.range === helper)) continue;
      ranges.push({ methodName: helper.name, range: helper });
      if (!method.followed.includes(helper.name)) method.followed.push(helper.name);
    }
    for (const other of calls.otherClasses) {
      if (!method.notFollowed.includes(other)) method.notFollowed.push(other);
    }
  }
  return ranges;
}

/** Scans the methods of one class, applies the fixes when asked, and says whether the file changed. */
async function scanClass(
  filePath: string,
  targets: ScannedMethod[],
  projectClasses: Set<string>,
  fix: boolean
): Promise<boolean> {
  const code = await fs.promises.readFile(filePath, 'utf8');
  const masked = maskApex(code);
  const methods = findMethods(masked);
  const allEdits: Edit[] = [];
  const scannedRanges = new Set<MethodRange>();

  for (const method of targets) {
    method.filePath = filePath;
    const own = methods.get(method.methodName.toLowerCase());
    if (!own) {
      method.problem = 'method not found in the class';
      continue;
    }
    const ranges = collectRanges(method, own, masked, methods, projectClasses);

    // A helper shared by two scanned methods is edited once.
    const unscanned = ranges.filter((entry) => !scannedRanges.has(entry.range));
    ranges.forEach((entry) => scannedRanges.add(entry.range));
    allEdits.push(...scanRanges(code, masked, method.className, unscanned, fix).edits);
    method.queries = scanRanges(code, masked, method.className, ranges, false).queries.map((query) => ({
      ...query,
      fixed: fix && query.kind === 'BUILDER',
    }));
  }

  if (allEdits.length === 0) return false;
  const updated = applyEdits(code, allEdits);
  if (updated === code) return false;
  await fs.promises.writeFile(filePath, updated, 'utf8');
  return true;
}

/**
 * Finds the Apex methods that custom LWCs call, plus the methods of the same class they call,
 * and sorts every query in them. With fix, builder queries are swapped to the audited wrapper.
 */
export async function scanLwcQueries(options: SoqlScanOptions): Promise<SoqlScanResult> {
  const files = await listFiles(options.sourcepath, options.exclude);
  const classFiles = new Map<string, string>();
  for (const filePath of files) {
    if (filePath.endsWith('.cls')) classFiles.set(path.basename(filePath, '.cls').toLowerCase(), filePath);
  }
  const projectClasses = new Set(classFiles.keys());

  const imports: ApexImport[] = [];
  for (const filePath of files.filter(isLwcSource)) {
    const component = path.basename(path.dirname(filePath));
    // eslint-disable-next-line no-await-in-loop -- files are small and read in order
    imports.push(...findApexImports(await fs.promises.readFile(filePath, 'utf8'), component));
  }

  const byMethod = groupByMethod(imports);
  const byClass = new Map<string, ScannedMethod[]>();
  for (const method of byMethod.values()) {
    const key = method.className.toLowerCase();
    byClass.set(key, [...(byClass.get(key) ?? []), method]);
  }

  const modifiedFiles: string[] = [];
  for (const [classKey, targets] of byClass) {
    const filePath = classFiles.get(classKey);
    if (!filePath) {
      for (const method of targets) method.problem = 'class not found in source';
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- classes are read and fixed one at a time
    if (await scanClass(filePath, targets, projectClasses, options.fix === true)) modifiedFiles.push(filePath);
  }

  const methods = [...byMethod.values()].sort((a, b) =>
    `${a.className}.${a.methodName}`.localeCompare(`${b.className}.${b.methodName}`)
  );
  return { methods, summary: summarize(methods), modifiedFiles };
}
