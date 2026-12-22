import { createHash } from 'node:crypto';
import ignore from 'ignore';
import type { FileClass } from './types.js';

/**
 * Classification rules, global to the server (PLAN §1 "Rules"). Language and the excluded flag
 * are derived from a line's current path only. The whole table is hashed into `rulesHash`, so any
 * edit here changes the analysis key.
 *
 * Paths are handled as "binary strings" (latin1, one char per byte), so matching works for any
 * byte sequence. Configured patterns are converted from UTF-8 to the same representation.
 */
export interface Rules {
  /** Language by exact file name (case-sensitive), checked before extensions. */
  languageByFilename: Record<string, string>;
  /** Language by lower-cased extension without the dot; the longest matching suffix wins. */
  languageByExtension: Record<string, string>;
  /** Language for anything unmatched. */
  defaultLanguage: string;
  /** A path containing one of these directory names (any depth) is vendored → excluded. */
  excludedDirectories: string[];
  /** Exact file names excluded (lockfiles, generated manifests). */
  excludedFilenames: string[];
  /** Lower-cased file name suffixes excluded (minified and generated code). */
  excludedSuffixes: string[];
  /** Additional positive gitignore-style patterns. */
  excludePaths?: readonly string[];
  components?: readonly ComponentRule[];
}

export const DEFAULT_RULES: Rules = {
  languageByFilename: {
    Dockerfile: 'Dockerfile',
    Containerfile: 'Dockerfile',
    Makefile: 'Makefile',
    GNUmakefile: 'Makefile',
    makefile: 'Makefile',
    CMakeLists: 'CMake',
    'CMakeLists.txt': 'CMake',
    Gemfile: 'Ruby',
    Rakefile: 'Ruby',
    Jenkinsfile: 'Groovy',
    Vagrantfile: 'Ruby',
    'go.mod': 'Go Module',
    'go.sum': 'Go Checksums',
    '.gitignore': 'Ignore List',
    '.dockerignore': 'Ignore List',
    '.gitattributes': 'Git Attributes',
    '.mailmap': 'Git Config',
    '.gitmodules': 'Git Config',
    '.editorconfig': 'EditorConfig',
    LICENSE: 'Text',
    'LICENSE.txt': 'Text',
    COPYING: 'Text',
  },
  languageByExtension: {
    ts: 'TypeScript',
    mts: 'TypeScript',
    cts: 'TypeScript',
    tsx: 'TSX',
    'd.ts': 'TypeScript',
    js: 'JavaScript',
    mjs: 'JavaScript',
    cjs: 'JavaScript',
    jsx: 'JavaScript',
    vue: 'Vue',
    svelte: 'Svelte',
    json: 'JSON',
    jsonc: 'JSON',
    json5: 'JSON5',
    html: 'HTML',
    htm: 'HTML',
    css: 'CSS',
    scss: 'SCSS',
    sass: 'Sass',
    less: 'Less',
    go: 'Go',
    py: 'Python',
    pyi: 'Python',
    rb: 'Ruby',
    erb: 'HTML+ERB',
    rake: 'Ruby',
    java: 'Java',
    kt: 'Kotlin',
    kts: 'Kotlin',
    scala: 'Scala',
    groovy: 'Groovy',
    gradle: 'Groovy',
    c: 'C',
    h: 'C',
    cc: 'C++',
    cpp: 'C++',
    cxx: 'C++',
    hh: 'C++',
    hpp: 'C++',
    hxx: 'C++',
    cs: 'C#',
    fs: 'F#',
    rs: 'Rust',
    swift: 'Swift',
    m: 'Objective-C',
    mm: 'Objective-C++',
    php: 'PHP',
    pl: 'Perl',
    pm: 'Perl',
    lua: 'Lua',
    r: 'R',
    dart: 'Dart',
    ex: 'Elixir',
    exs: 'Elixir',
    erl: 'Erlang',
    hs: 'Haskell',
    clj: 'Clojure',
    elm: 'Elm',
    zig: 'Zig',
    nix: 'Nix',
    sh: 'Shell',
    bash: 'Shell',
    zsh: 'Shell',
    fish: 'fish',
    ps1: 'PowerShell',
    bat: 'Batchfile',
    cmd: 'Batchfile',
    sql: 'SQL',
    graphql: 'GraphQL',
    gql: 'GraphQL',
    proto: 'Protocol Buffer',
    tf: 'HCL',
    hcl: 'HCL',
    yml: 'YAML',
    yaml: 'YAML',
    toml: 'TOML',
    ini: 'INI',
    cfg: 'INI',
    xml: 'XML',
    xsd: 'XML',
    svg: 'SVG',
    md: 'Markdown',
    markdown: 'Markdown',
    mdx: 'MDX',
    rst: 'reStructuredText',
    adoc: 'AsciiDoc',
    tex: 'TeX',
    txt: 'Text',
    csv: 'CSV',
    tsv: 'TSV',
    tmpl: 'Text',
    tpl: 'Text',
    mk: 'Makefile',
    cmake: 'CMake',
    dockerfile: 'Dockerfile',
    ipynb: 'Jupyter Notebook',
  },
  defaultLanguage: 'Other',
  excludedDirectories: [
    'vendor',
    'vendors',
    'node_modules',
    'bower_components',
    'third_party',
    'third-party',
    'thirdparty',
    'external',
    '.yarn',
  ],
  excludedFilenames: [
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'bun.lock',
    'composer.lock',
    'Gemfile.lock',
    'Cargo.lock',
    'Pipfile.lock',
    'poetry.lock',
    'uv.lock',
    'pdm.lock',
    'go.sum',
    'go.work.sum',
    'mix.lock',
    'pubspec.lock',
    'Podfile.lock',
    'Package.resolved',
    'packages.lock.json',
    'flake.lock',
    'gradle.lockfile',
    'deno.lock',
  ],
  excludedSuffixes: [
    '.min.js',
    '.min.css',
    '.min.mjs',
    '.bundle.js',
    '.pb.go',
    '.pb.gw.go',
    '_pb2.py',
    '_pb2_grpc.py',
    '.pb.cc',
    '.pb.h',
    '.generated.ts',
    '.generated.js',
    '.g.dart',
    '.freezed.dart',
    '.designer.cs',
    '.snap',
  ],
};

function trimPattern(raw: string): string {
  const pattern = raw.trimStart();
  const trimmed = pattern.trimEnd();
  if (trimmed.length === pattern.length) return trimmed;
  // Keep the first trailing space if it is escaped, as in a gitignore pattern.
  let startOfEscapes = trimmed.length;
  while (startOfEscapes > 0 && trimmed[startOfEscapes - 1] === '\\') startOfEscapes--;
  return (trimmed.length - startOfEscapes) % 2 === 1
    ? trimmed + pattern.charAt(trimmed.length)
    : trimmed;
}

function normalizeExcludePaths(patterns: readonly string[]): string[] {
  return [...new Set(patterns.map(trimPattern))].sort();
}

/**
 * Exclusions applied when `WDW_EXCLUDE_PATHS` is unset or empty: data, documents, office files,
 * archives and packages, which are rarely hand-written code.
 */
export const DEFAULT_EXCLUDE_PATHS: readonly string[] = [
  '*.csv',
  '*.deb',
  '*.doc',
  '*.docm',
  '*.docx',
  '*.dotm',
  '*.dotx',
  '*.jmx',
  '*.json',
  '*.odp',
  '*.ods',
  '*.odt',
  '*.pdf',
  '*.pickle',
  '*.pkl',
  '*.potm',
  '*.potx',
  '*.pps',
  '*.ppsm',
  '*.ppsx',
  '*.ppt',
  '*.pptm',
  '*.pptx',
  '*.rpm',
  '*.rtf',
  '*.svg',
  '*.tsv',
  '*.txt',
  '*.xls',
  '*.xlsb',
  '*.xlsm',
  '*.xlsx',
  '*.xltm',
  '*.xltx',
  '*.zip',
];

/** Value of `WDW_EXCLUDE_PATHS` that disables every configurable exclusion. */
export const NO_EXCLUDE_PATHS = 'none';

/**
 * Parse the worker's comma-separated list. An unset or empty variable gives
 * `DEFAULT_EXCLUDE_PATHS`; `none` gives no additional pattern (built-in rules only).
 */
export function parseExcludePaths(raw: string | undefined): string[] {
  if (raw === undefined || raw === '') return normalizeExcludePaths(DEFAULT_EXCLUDE_PATHS);
  if (raw.trim() === NO_EXCLUDE_PATHS) return [];
  const maxPatterns = 100;
  const maxPatternBytes = 256;
  const patterns = raw.split(',');
  if (patterns.length > maxPatterns) {
    throw new ExcludePathsError(`must contain at most ${String(maxPatterns)} patterns`);
  }
  for (const [index, rawPattern] of patterns.entries()) {
    const pattern = trimPattern(rawPattern);
    const prefix = `pattern ${String(index + 1)}`;
    if (/\p{Cc}/u.test(rawPattern))
      throw new ExcludePathsError(`${prefix} contains a control character`);
    if (pattern === '') throw new ExcludePathsError(`${prefix} is empty`);
    if (Buffer.byteLength(pattern) > maxPatternBytes) {
      throw new ExcludePathsError(`${prefix} exceeds ${String(maxPatternBytes)} bytes`);
    }
    if (pattern.startsWith('!') || pattern.startsWith('#')) {
      throw new ExcludePathsError(
        `${prefix} must be a positive glob (escape a literal leading ! or #)`,
      );
    }
  }
  return normalizeExcludePaths(patterns);
}

export class ExcludePathsError extends Error {
  constructor(reason: string) {
    super(`WDW_EXCLUDE_PATHS ${reason}.`);
    this.name = 'ExcludePathsError';
  }
}

export interface ComponentRule {
  name: string;
  pattern: string;
}

export class ComponentsError extends Error {
  constructor() {
    super(
      'WDW_COMPONENTS must contain up to 100 name=positive-glob entries. Use labels of 1–64 characters without path separators. Other and Others are reserved.',
    );
  }
}

/** Order matters. Neither labels nor patterns belong in validation errors. */
export function parseComponents(raw: string | undefined): ComponentRule[] | undefined {
  if (!raw) return undefined;
  const entries = raw.split(',');
  if (entries.length > 100) throw new ComponentsError();
  return entries.map((entry) => {
    const split = entry.indexOf('=');
    const name = entry.slice(0, split).trim();
    if (
      split < 1 ||
      !name ||
      name.length > 64 ||
      /^Others?$/i.test(name) ||
      /[\\/]/u.test(name) ||
      /\p{Cc}/u.test(entry)
    )
      throw new ComponentsError();
    const pattern = trimPattern(entry.slice(split + 1));
    try {
      // Validate like an exclusion, keeping "none" as a literal glob here.
      if (!pattern) throw new ComponentsError();
      parseExcludePaths(pattern);
      matcher(pattern).ignores('probe');
    } catch {
      throw new ComponentsError();
    }
    return { name, pattern };
  });
}

function matcher(pattern: string) {
  return ignore({ ignorecase: false }).add(Buffer.from(pattern).toString('latin1'));
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function rulesHash(rules: Rules = DEFAULT_RULES): string {
  const { excludePaths = [], components, ...base } = rules;
  const builtIn = components?.length ? { ...base, components } : base;
  const patterns = normalizeExcludePaths(excludePaths);
  // Keep the existing hash when no additional exclusions are configured.
  const effective = patterns.length > 0 ? { ...builtIn, excludePaths: patterns } : builtIn;
  return createHash('sha256').update(canonicalJson(effective)).digest('hex');
}

/** Classifies paths (binary strings) into language + excluded, with a per-path cache. */
export class Classifier {
  private components: { name: string; glob: ReturnType<typeof matcher> }[] = [];
  private readonly cache = new Map<string, FileClass>();
  private readonly excludedDirs: Set<string>;
  private readonly excludedNames: Set<string>;
  private readonly byFilename: Map<string, string>;
  private readonly byExtension: Map<string, string>;
  private readonly excludedPaths: ReturnType<typeof ignore> | undefined;

  constructor(private readonly rules: Rules = DEFAULT_RULES) {
    this.excludedDirs = new Set(rules.excludedDirectories);
    this.excludedNames = new Set(rules.excludedFilenames);
    this.byFilename = new Map(Object.entries(rules.languageByFilename));
    this.byExtension = new Map(Object.entries(rules.languageByExtension));
    const patterns = normalizeExcludePaths(rules.excludePaths ?? []);
    if (patterns.length > 0) {
      this.excludedPaths = ignore({ ignorecase: false }).add(
        patterns.map((pattern) => Buffer.from(pattern).toString('latin1')),
      );
    }
  }

  classify(path: string): FileClass {
    let cls = this.cache.get(path);
    if (!cls) {
      cls = this.compute(path);
      this.cache.set(path, cls);
    }
    return cls;
  }

  private compute(path: string): FileClass {
    const segments = path.split('/');
    const name = segments[segments.length - 1] ?? '';
    const lower = name.toLowerCase();
    let excluded = this.excludedNames.has(name);
    if (!excluded) {
      for (let i = 0; i < segments.length - 1; i++) {
        if (this.excludedDirs.has(segments[i] ?? '')) {
          excluded = true;
          break;
        }
      }
    }
    if (!excluded) excluded = this.rules.excludedSuffixes.some((s) => lower.endsWith(s));
    if (!excluded && this.excludedPaths) excluded = this.excludedPaths.ignores(path);
    const cls: FileClass = { language: this.language(name, lower), excluded };
    if (this.rules.components?.length) {
      // Each matcher caches every path it sees. Bound those duplicate caches
      // while retaining the final classification once per distinct path.
      if (this.cache.size % 1024 === 0)
        this.components = this.rules.components.map(({ name, pattern }) => ({
          name,
          glob: matcher(pattern),
        }));
      cls.component = this.components.find(({ glob }) => glob.ignores(path))?.name ?? 'Other';
    }
    return cls;
  }

  private language(name: string, lower: string): string {
    const byName = this.byFilename.get(name);
    if (byName) return byName;
    // Try every suffix after a dot, longest first ("a.d.ts" → "d.ts" before "ts").
    let dot = lower.indexOf('.', lower.startsWith('.') ? 1 : 0);
    while (dot !== -1) {
      const lang = this.byExtension.get(lower.slice(dot + 1));
      if (lang) return lang;
      dot = lower.indexOf('.', dot + 1);
    }
    return this.rules.defaultLanguage;
  }
}
