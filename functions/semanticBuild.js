'use strict';

/**
 * @fileoverview The Fomantic UI (Semantic UI) toolchain for Fabric applications.
 *
 * `@fabric/http` keeps only the **fabric** theme layer (`libraries/fomantic/src/theme.config` and
 * `src/themes/fabric/`); everything else — definitions, the **default** theme, the Gulp tasks — comes
 * from the installed `fomantic-ui` package. An application needs no Semantic files of its own for the
 * defaults: {@link sync} copies the prebuilt CSS, JS, and theme assets this package ships. To customize,
 * an application adds only the Fomantic site files it changes under `semantic/site/` (for example
 * `semantic/site/globals/site.variables` with `@primaryColor: #663399;`), installs `fomantic-ui`, and
 * {@link build} compiles the fabric theme with those overrides on top. {@link run} picks between them.
 */
const fileSystem = require('node:fs');
const os = require('os');
const nodePath = require('node:path');
const { spawnSync } = require('child_process');
const { importTwemoji } = require('./twemoji');

/**
 * Absolute path with null bytes removed. Relative values are taken from the current directory.
 * @param {string} value
 * @returns {string}
 * @private
 */
function sanitizePath (value) {
  const text = String(value == null ? '' : value).replace(/\0/g, '');
  if (!text) throw new Error('empty path');
  const absolute = nodePath.isAbsolute(text) ? text : process.cwd() + nodePath.sep + text;
  let normal = nodePath.normalize(absolute);
  if (normal.length > 1 && normal.endsWith(nodePath.sep)) normal = normal.slice(0, -1);
  return normal;
}

/**
 * A path under `root`. Each piece is one segment: `..` and absolute pieces are refused.
 * @param {string} root Absolute directory.
 * @param {...string} parts
 * @returns {string}
 * @private
 */
function sanitizeChild (root, ...parts) {
  let current = root;
  for (const part of parts) {
    for (const piece of String(part).split(/[\\/]/)) {
      if (!piece || piece === '.') continue;
      if (piece === '..' || piece.includes('\0')) throw new Error('path escapes the build directory');
      current = current.endsWith(nodePath.sep) ? current + piece : current + nodePath.sep + piece;
    }
  }
  return current;
}

/**
 * Resolve a CSS `url()` against `root`. An absolute reference is returned unchanged so the caller
 * can see that it leaves the folder.
 * @param {string} root
 * @param {string} ref
 * @returns {string}
 * @private
 */
function sanitizeResource (root, ref) {
  const base = sanitizePath(root);
  const rel = String(ref).split(/[?#]/)[0].replace(/\0/g, '');
  if (nodePath.isAbsolute(rel)) return nodePath.normalize(rel);
  const stack = base.split(nodePath.sep);
  for (const piece of rel.split(/[\\/]/)) {
    if (!piece || piece === '.') continue;
    if (piece === '..') {
      if (stack.length > 1) stack.pop();
      continue;
    }
    stack.push(piece);
  }
  let file = '';
  for (const piece of stack) {
    if (!file) file = piece || nodePath.sep;
    else file = file.endsWith(nodePath.sep) ? file + piece : file + nodePath.sep + piece;
  }
  return file;
}

const PACKAGE_ROOT = sanitizePath(__dirname + nodePath.sep + '..');
const PACKAGE_ASSETS = sanitizeChild(PACKAGE_ROOT, 'assets');
const THEME_SOURCE = sanitizeChild(PACKAGE_ROOT, 'libraries', 'fomantic', 'src');
const THEME = 'fabric';
const SITE_DIRECTORY = 'semantic/site';

const COMPONENTS = [
  'reset', 'site', 'button', 'container', 'divider', 'emoji', 'flag', 'header', 'icon', 'image', 'input',
  'label', 'list', 'loader', 'rail', 'reveal', 'segment', 'step', 'text', 'breadcrumb', 'form', 'grid',
  'menu', 'message', 'table', 'ad', 'card', 'comment', 'feed', 'item', 'statistic', 'accordion',
  'calendar', 'checkbox', 'dimmer', 'dropdown', 'embed', 'flyout', 'modal', 'nag', 'placeholder', 'popup',
  'progress', 'slider', 'rating', 'search', 'shape', 'sidebar', 'sticky', 'tab', 'toast', 'transition',
  'api', 'state', 'visibility'
];

const ROOT_FILES = [
  'semantic.min.css',
  'semantic.css',
  'semantic.rtl.min.css',
  'semantic.rtl.css',
  'semantic.min.js',
  'semantic.js'
];

const SCRIPT_FILES = ROOT_FILES.filter((name) => name.endsWith('.js'));
const STYLE_FILES = ROOT_FILES.filter((name) => name.endsWith('.css'));

/** @private */
function copyFile (from, to) {
  if (!fileSystem.existsSync(from)) return false;
  fileSystem.mkdirSync(nodePath.dirname(to), { recursive: true });
  fileSystem.copyFileSync(from, to);
  return true;
}

/**
 * @private
 * Replace `<themes>/<name>` with `source`. `themes` may be a symlink (e.g. into `assets/styles`) and may
 * hold other themes, so only that one folder is replaced, at its real location.
 */
function replaceTheme (source, themes, name) {
  const themeRoot = sanitizePath(themes);
  const origin = sanitizePath(source);
  fileSystem.mkdirSync(themeRoot, { recursive: true });
  const target = sanitizeChild(fileSystem.realpathSync(themeRoot), name);
  if (origin === target) return;
  fileSystem.rmSync(target, { recursive: true, force: true });
  fileSystem.cpSync(origin, target, { recursive: true });
}

/**
 * Every `node_modules` folder Node searches from `directory`, nearest first.
 * @private
 */
function nodeModulePaths (directory) {
  const paths = [];
  let dir = sanitizePath(directory);
  for (;;) {
    if (nodePath.basename(dir) !== 'node_modules') paths.push(sanitizeChild(dir, 'node_modules'));
    const parent = nodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return paths;
}

/**
 * Locate the `fomantic-ui` package: the application's own install first, then the one installed with
 * `@fabric/http`.
 * @param {string} [root] Application root.
 * @returns {string|null} Absolute path of the `fomantic-ui` package, or null.
 */
function resolveFomantic (root = process.cwd()) {
  for (const base of [root, PACKAGE_ROOT]) {
    try {
      return nodePath.dirname(require.resolve('fomantic-ui/package.json', { paths: [sanitizePath(base)] }));
    } catch (_) { /* not installed there */ }
  }
  return null;
}

/**
 * Find resources the Semantic CSS in `assets` loads that are remote (CDN fonts, Twemoji on jsDelivr, …)
 * or missing from `assets`.
 * @param {string} assets Folder holding `semantic*.css`.
 * @returns {string[]} One line per problem; empty when every resource is local and present.
 */
function checkCssResources (assets) {
  const root = sanitizePath(assets);
  const problems = new Set();
  for (const name of STYLE_FILES) {
    const cssPath = sanitizeChild(root, name);
    if (!fileSystem.existsSync(cssPath)) continue;
    const css = fileSystem.readFileSync(cssPath, 'utf8');
    for (const match of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
      const ref = match[2].trim();
      if (ref.startsWith('data:') || ref.startsWith('#')) continue;
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) {
        problems.add(`${name}: external resource ${ref}`);
        continue;
      }
      const file = sanitizeResource(root, ref);
      if (!file.startsWith(root + nodePath.sep) || !fileSystem.existsSync(file)) {
        problems.add(`${name}: missing ${ref}`);
      }
    }
  }
  return [...problems];
}

/**
 * Lay out a Fomantic build directory: `fomantic-ui`'s sources and Gulp tasks, the fabric theme over
 * them, the application's site overrides (only the files it has), and a `semantic.json`.
 * @param {Object} options
 * @param {string} options.fomantic Path of the `fomantic-ui` package.
 * @param {string} options.stage Empty directory to fill.
 * @param {string} [options.site] Application `site/` folder with Fomantic site overrides.
 * @returns {string} The stage directory.
 */
function stage ({ fomantic, stage: dir, site }) {
  const root = sanitizePath(dir);
  const packageRoot = sanitizePath(fomantic);
  const src = sanitizeChild(root, 'src');
  const upstream = sanitizeChild(packageRoot, 'src');
  const version = String(JSON.parse(fileSystem.readFileSync(sanitizeChild(packageRoot, 'package.json'), 'utf8')).version).split('+')[0];

  // Fomantic finds semantic.json by walking up from its own tasks/, so the tasks are copied, not linked.
  fileSystem.cpSync(sanitizeChild(packageRoot, 'tasks'), sanitizeChild(root, 'tasks'), { recursive: true });
  fileSystem.copyFileSync(sanitizeChild(packageRoot, 'gulpfile.js'), sanitizeChild(root, 'gulpfile.js'));
  fileSystem.mkdirSync(src, { recursive: true });
  for (const name of ['semantic.less', 'theme.less', 'overrides.less']) {
    fileSystem.copyFileSync(sanitizeChild(upstream, name), sanitizeChild(src, name));
  }
  fileSystem.cpSync(sanitizeChild(upstream, 'definitions'), sanitizeChild(src, 'definitions'), { recursive: true });
  // The fabric theme carries its own fonts; the default theme's would ship unused.
  const defaultAssets = sanitizeChild(upstream, 'themes', 'default', 'assets');
  fileSystem.cpSync(sanitizeChild(upstream, 'themes', 'default'), sanitizeChild(src, 'themes', 'default'), {
    recursive: true,
    filter: (from) => from !== defaultAssets && !from.startsWith(defaultAssets + nodePath.sep)
  });

  const twemoji = sanitizeChild(THEME_SOURCE, 'themes', THEME, 'assets', 'twemoji');
  fileSystem.cpSync(sanitizeChild(THEME_SOURCE, 'themes', THEME), sanitizeChild(src, 'themes', THEME), {
    recursive: true,
    filter: (from) => from !== twemoji && !from.startsWith(twemoji + nodePath.sep)
  });
  fileSystem.copyFileSync(sanitizeChild(THEME_SOURCE, 'theme.config'), sanitizeChild(src, 'theme.config'));

  fileSystem.cpSync(sanitizeChild(upstream, '_site'), sanitizeChild(src, 'site'), { recursive: true });
  if (site) fileSystem.cpSync(sanitizePath(site), sanitizeChild(src, 'site'), { recursive: true });

  fileSystem.writeFileSync(sanitizeChild(root, 'semantic.json'), JSON.stringify({
    base: '',
    paths: {
      source: {
        config: 'src/theme.config',
        definitions: 'src/definitions/',
        site: 'src/site/',
        themes: 'src/themes/'
      },
      output: {
        packaged: 'dist/',
        uncompressed: 'dist/components/',
        compressed: 'dist/components/',
        themes: 'dist/themes/'
      },
      clean: 'dist/'
    },
    permission: false,
    autoInstall: false,
    rtl: 'both',
    components: COMPONENTS,
    version
  }, null, 2) + '\n');
  return root;
}

/**
 * Run Fomantic's `build` task in a stage, resolving its dependencies the way `fomantic-ui` would.
 * @private
 */
function runGulp (dir, fomantic) {
  const root = sanitizePath(dir);
  const packageRoot = sanitizePath(fomantic);
  const gulpfile = sanitizeChild(root, 'gulpfile.js');
  const searchPath = [sanitizeChild(packageRoot, 'node_modules'), ...nodeModulePaths(packageRoot), process.env.NODE_PATH]
    .filter(Boolean)
    .join(nodePath.delimiter);
  const runner = [
    'const gulpfile = process.argv[1];',
    "const gulp = require(require('module').createRequire(gulpfile).resolve('gulp'));",
    'require(gulpfile);',
    "gulp.series('build')((error) => { if (error) { console.error(error); process.exit(1); } });"
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', runner, gulpfile], {
    cwd: root,
    env: { ...process.env, NODE_PATH: searchPath },
    stdio: 'inherit'
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Fomantic build exited with ${result.status}`);
}

/**
 * Copy Semantic assets from a source laid out like this package's `assets/` into `to`: the root
 * `semantic*` files, `scripts/semantic*.js`, `styles/semantic*.css` files `to` already has, and each
 * theme folder.
 * @private
 */
function publish (from, to, themes) {
  const destination = sanitizePath(to);
  const files = sanitizePath(from.root);
  const themeFiles = sanitizePath(from.themes);
  for (const name of ROOT_FILES) copyFile(sanitizeChild(files, name), sanitizeChild(destination, name));
  for (const name of SCRIPT_FILES) copyFile(sanitizeChild(files, name), sanitizeChild(destination, 'scripts', name));
  for (const name of STYLE_FILES) {
    const target = sanitizeChild(destination, 'styles', name);
    if (fileSystem.existsSync(target)) copyFile(sanitizeChild(files, name), target);
  }
  for (const name of themes) replaceTheme(sanitizeChild(themeFiles, name), sanitizeChild(destination, 'themes'), name);
}

/**
 * Import Twemoji into `assets` and fail on any CSS resource that is remote or missing.
 * @private
 */
async function finish (assets, { log, twemoji }) {
  const root = sanitizePath(assets);
  if (twemoji === false) return checkOrThrow(root, (line) => !line.includes('/twemoji/'));
  const destination = sanitizeChild(root, 'themes', THEME, 'assets', 'twemoji');
  const { tag, count, skipped } = await importTwemoji(destination);
  log(`[fabric-http] Twemoji ${tag}: ${count} SVGs ${skipped ? 'already in' : 'imported into'} ${destination}`);
  checkOrThrow(root);
}

/** @private */
function checkOrThrow (assets, keep = () => true) {
  const problems = checkCssResources(assets).filter(keep);
  if (problems.length > 0) {
    throw new Error(`${problems.length} CSS resource(s) are not in ${assets}:\n${problems.slice(0, 20).join('\n')}`);
  }
}

/**
 * Compile the fabric theme with Fomantic, plus the application's site overrides when it has any, into
 * `output`. Needs `fomantic-ui` installed (the application's, else `@fabric/http`'s).
 * @param {Object} [options]
 * @param {string} [options.root] Application root (default: this package).
 * @param {string|false} [options.site] Site overrides folder (default `<root>/semantic/site` when present).
 * @param {string} [options.output] Assets folder to write (default `<root>/assets`).
 * @param {Function} [options.log] Logger (default `console.log`).
 * @param {boolean} [options.twemoji] `false` skips importing (and checking for) the Twemoji SVGs.
 * @returns {Promise<{ output: string, fomantic: string, site: string|null }>}
 */
async function build (options = {}) {
  const root = sanitizePath(options.root || PACKAGE_ROOT);
  const output = sanitizePath(options.output || sanitizeChild(root, 'assets'));
  const log = options.log || console.log;
  const defaultSite = sanitizeChild(root, SITE_DIRECTORY);
  const site = options.site === false
    ? null
    : (options.site ? sanitizePath(options.site) : (fileSystem.existsSync(defaultSite) ? defaultSite : null));

  const fomantic = resolveFomantic(root);
  if (!fomantic) {
    throw new Error('fomantic-ui is not installed. Customizing the Semantic theme needs it: npm i -D fomantic-ui');
  }
  if (site && !fileSystem.statSync(site).isDirectory()) throw new Error(`Not a folder: ${site}`);

  const dir = fileSystem.mkdtempSync(sanitizeChild(sanitizePath(os.tmpdir()), 'fabric-semantic-'));
  try {
    log(`[fabric-http] Fomantic ${fomantic}${site ? ` with site overrides from ${site}` : ''}`);
    stage({ fomantic, stage: dir, site });
    runGulp(dir, fomantic);

    const dist = sanitizeChild(dir, 'dist');
    if (!fileSystem.existsSync(sanitizeChild(dist, 'semantic.min.css'))) {
      throw new Error('Fomantic reported success but dist/semantic.min.css is missing.');
    }
    // Ship the theme's font binaries exactly as committed, whatever Gulp did to them.
    const distAssets = sanitizeChild(dist, 'themes', THEME, 'assets');
    fileSystem.rmSync(distAssets, { recursive: true, force: true });
    fileSystem.cpSync(sanitizeChild(dir, 'src', 'themes', THEME, 'assets'), distAssets, { recursive: true });

    const themes = fileSystem.readdirSync(sanitizeChild(dist, 'themes'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    publish({ root: dist, themes: sanitizeChild(dist, 'themes') }, output, themes);
  } finally {
    fileSystem.rmSync(dir, { recursive: true, force: true });
  }

  await finish(output, { log, twemoji: options.twemoji });
  log(`[fabric-http] Semantic build → ${output}`);
  return { output, fomantic, site };
}

/**
 * Copy the prebuilt Semantic assets this package ships (fabric theme, no overrides) into `to`.
 * @param {Object} options
 * @param {string} options.to Application assets folder.
 * @param {string} [options.from] Source assets folder (default: this package's `assets/`).
 * @param {Function} [options.log] Logger (default `console.log`).
 * @param {boolean} [options.twemoji] `false` skips importing (and checking for) the Twemoji SVGs.
 * @returns {Promise<{ to: string, copied: boolean }>}
 */
async function sync (options = {}) {
  if (!options.to) throw new Error('sync needs a destination folder (to)');
  const to = sanitizePath(options.to);
  const from = sanitizePath(options.from || PACKAGE_ASSETS);
  const log = options.log || console.log;
  if (!fileSystem.existsSync(sanitizeChild(from, 'semantic.min.css'))) {
    throw new Error(`No prebuilt Semantic assets in ${from}`);
  }
  if (!fileSystem.existsSync(sanitizeChild(from, 'themes', THEME))) throw new Error(`No "${THEME}" theme in ${from}`);
  if (from === to) return { to, copied: false };

  publish({ root: from, themes: sanitizeChild(from, 'themes') }, to, [THEME]);
  await finish(to, { log, twemoji: options.twemoji });
  log(`[fabric-http] Semantic assets ${from} → ${to}`);
  return { to, copied: true };
}

/**
 * Build when the application has site overrides (`<root>/semantic/site`), otherwise copy the prebuilt
 * assets. This is the `fabric-http-semantic` command.
 * @param {Object} [options]
 * @param {string} [options.root] Application root (default `process.cwd()`).
 * @param {string} [options.output] Assets folder (default `<root>/assets`).
 * @param {Function} [options.log] Logger (default `console.log`).
 * @param {boolean} [options.twemoji] `false` skips importing (and checking for) the Twemoji SVGs.
 * @returns {Promise<Object>} The result of {@link build} or {@link sync}.
 */
async function run (options = {}) {
  const root = sanitizePath(options.root || process.cwd());
  const output = sanitizePath(options.output || sanitizeChild(root, 'assets'));
  if (root === PACKAGE_ROOT || fileSystem.existsSync(sanitizeChild(root, SITE_DIRECTORY))) {
    return build({ ...options, root, output });
  }
  return sync({ ...options, to: output });
}

module.exports = {
  COMPONENTS,
  SITE_DIRECTORY,
  THEME,
  build,
  checkCssResources,
  resolveFomantic,
  run,
  stage,
  sync
};
