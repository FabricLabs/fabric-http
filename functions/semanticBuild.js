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
const fileSystem = require('fs');
const os = require('os');
const nodePath = require('path');
const { spawnSync } = require('child_process');
const { importTwemoji } = require('./twemoji');

const PACKAGE_ROOT = nodePath.resolve(__dirname, '..');
const PACKAGE_ASSETS = nodePath.join(PACKAGE_ROOT, 'assets');
const THEME_SOURCE = nodePath.join(PACKAGE_ROOT, 'libraries', 'fomantic', 'src');
const THEME = 'fabric';
const SITE_DIRECTORY = nodePath.join('semantic', 'site');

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
  fileSystem.mkdirSync(themes, { recursive: true });
  const target = nodePath.join(fileSystem.realpathSync(themes), name);
  if (nodePath.resolve(source) === target) return;
  fileSystem.rmSync(target, { recursive: true, force: true });
  fileSystem.cpSync(source, target, { recursive: true });
}

/**
 * Every `node_modules` folder Node searches from `directory`, nearest first.
 * @private
 */
function nodeModulePaths (directory) {
  const paths = [];
  let dir = nodePath.resolve(directory);
  for (;;) {
    if (nodePath.basename(dir) !== 'node_modules') paths.push(nodePath.join(dir, 'node_modules'));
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
      return nodePath.dirname(require.resolve('fomantic-ui/package.json', { paths: [base] }));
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
  const root = nodePath.resolve(assets);
  const problems = new Set();
  for (const name of STYLE_FILES) {
    const cssPath = nodePath.join(root, name);
    if (!fileSystem.existsSync(cssPath)) continue;
    const css = fileSystem.readFileSync(cssPath, 'utf8');
    for (const match of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)) {
      const ref = match[2].trim();
      if (ref.startsWith('data:') || ref.startsWith('#')) continue;
      if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(ref)) {
        problems.add(`${name}: external resource ${ref}`);
        continue;
      }
      const file = nodePath.resolve(root, ref.split(/[?#]/)[0]);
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
  const src = nodePath.join(dir, 'src');
  const upstream = nodePath.join(fomantic, 'src');
  const version = String(JSON.parse(fileSystem.readFileSync(nodePath.join(fomantic, 'package.json'), 'utf8')).version).split('+')[0];

  // Fomantic finds semantic.json by walking up from its own tasks/, so the tasks are copied, not linked.
  fileSystem.cpSync(nodePath.join(fomantic, 'tasks'), nodePath.join(dir, 'tasks'), { recursive: true });
  fileSystem.copyFileSync(nodePath.join(fomantic, 'gulpfile.js'), nodePath.join(dir, 'gulpfile.js'));
  fileSystem.mkdirSync(src, { recursive: true });
  for (const name of ['semantic.less', 'theme.less', 'overrides.less']) {
    fileSystem.copyFileSync(nodePath.join(upstream, name), nodePath.join(src, name));
  }
  fileSystem.cpSync(nodePath.join(upstream, 'definitions'), nodePath.join(src, 'definitions'), { recursive: true });
  // The fabric theme carries its own fonts; the default theme's would ship unused.
  const defaultAssets = nodePath.join(upstream, 'themes', 'default', 'assets');
  fileSystem.cpSync(nodePath.join(upstream, 'themes', 'default'), nodePath.join(src, 'themes', 'default'), {
    recursive: true,
    filter: (from) => from !== defaultAssets && !from.startsWith(defaultAssets + nodePath.sep)
  });

  const twemoji = nodePath.join(THEME_SOURCE, 'themes', THEME, 'assets', 'twemoji');
  fileSystem.cpSync(nodePath.join(THEME_SOURCE, 'themes', THEME), nodePath.join(src, 'themes', THEME), {
    recursive: true,
    filter: (from) => from !== twemoji && !from.startsWith(twemoji + nodePath.sep)
  });
  fileSystem.copyFileSync(nodePath.join(THEME_SOURCE, 'theme.config'), nodePath.join(src, 'theme.config'));

  fileSystem.cpSync(nodePath.join(upstream, '_site'), nodePath.join(src, 'site'), { recursive: true });
  if (site) fileSystem.cpSync(site, nodePath.join(src, 'site'), { recursive: true });

  fileSystem.writeFileSync(nodePath.join(dir, 'semantic.json'), JSON.stringify({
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
  return dir;
}

/**
 * Run Fomantic's `build` task in a stage, resolving its dependencies the way `fomantic-ui` would.
 * @private
 */
function runGulp (dir, fomantic) {
  const gulpfile = nodePath.join(dir, 'gulpfile.js');
  const nodePath = [nodePath.join(fomantic, 'node_modules'), ...nodeModulePaths(fomantic), process.env.NODE_PATH]
    .filter(Boolean)
    .join(nodePath.delimiter);
  const runner = [
    'const gulpfile = process.argv[1];',
    "const gulp = require(require('module').createRequire(gulpfile).resolve('gulp'));",
    'require(gulpfile);',
    "gulp.series('build')((error) => { if (error) { console.error(error); process.exit(1); } });"
  ].join('\n');
  const result = spawnSync(process.execPath, ['-e', runner, gulpfile], {
    cwd: dir,
    env: { ...process.env, NODE_PATH: nodePath },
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
  for (const name of ROOT_FILES) copyFile(nodePath.join(from.root, name), nodePath.join(to, name));
  for (const name of SCRIPT_FILES) copyFile(nodePath.join(from.root, name), nodePath.join(to, 'scripts', name));
  for (const name of STYLE_FILES) {
    const target = nodePath.join(to, 'styles', name);
    if (fileSystem.existsSync(target)) copyFile(nodePath.join(from.root, name), target);
  }
  for (const name of themes) replaceTheme(nodePath.join(from.themes, name), nodePath.join(to, 'themes'), name);
}

/**
 * Import Twemoji into `assets` and fail on any CSS resource that is remote or missing.
 * @private
 */
async function finish (assets, { log, twemoji }) {
  if (twemoji === false) return checkOrThrow(assets, (line) => !line.includes('/twemoji/'));
  const destination = nodePath.join(assets, 'themes', THEME, 'assets', 'twemoji');
  const { tag, count, skipped } = await importTwemoji(destination);
  log(`[fabric-http] Twemoji ${tag}: ${count} SVGs ${skipped ? 'already in' : 'imported into'} ${destination}`);
  checkOrThrow(assets);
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
  const root = nodePath.resolve(options.root || PACKAGE_ROOT);
  const output = nodePath.resolve(options.output || nodePath.join(root, 'assets'));
  const log = options.log || console.log;
  const defaultSite = nodePath.join(root, SITE_DIRECTORY);
  const site = options.site === false
    ? null
    : (options.site ? nodePath.resolve(options.site) : (fileSystem.existsSync(defaultSite) ? defaultSite : null));

  const fomantic = resolveFomantic(root);
  if (!fomantic) {
    throw new Error('fomantic-ui is not installed. Customizing the Semantic theme needs it: npm i -D fomantic-ui');
  }
  if (site && !fileSystem.statSync(site).isDirectory()) throw new Error(`Not a folder: ${site}`);

  const dir = fileSystem.mkdtempSync(nodePath.join(os.tmpdir(), 'fabric-semantic-'));
  try {
    log(`[fabric-http] Fomantic ${fomantic}${site ? ` with site overrides from ${site}` : ''}`);
    stage({ fomantic, stage: dir, site });
    runGulp(dir, fomantic);

    const dist = nodePath.join(dir, 'dist');
    if (!fileSystem.existsSync(nodePath.join(dist, 'semantic.min.css'))) {
      throw new Error('Fomantic reported success but dist/semantic.min.css is missing.');
    }
    // Ship the theme's font binaries exactly as committed, whatever Gulp did to them.
    const distAssets = nodePath.join(dist, 'themes', THEME, 'assets');
    fileSystem.rmSync(distAssets, { recursive: true, force: true });
    fileSystem.cpSync(nodePath.join(dir, 'src', 'themes', THEME, 'assets'), distAssets, { recursive: true });

    const themes = fileSystem.readdirSync(nodePath.join(dist, 'themes'), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    publish({ root: dist, themes: nodePath.join(dist, 'themes') }, output, themes);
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
  const to = nodePath.resolve(options.to);
  const from = nodePath.resolve(options.from || PACKAGE_ASSETS);
  const log = options.log || console.log;
  if (!fileSystem.existsSync(nodePath.join(from, 'semantic.min.css'))) {
    throw new Error(`No prebuilt Semantic assets in ${from}`);
  }
  if (!fileSystem.existsSync(nodePath.join(from, 'themes', THEME))) throw new Error(`No "${THEME}" theme in ${from}`);
  if (from === to) return { to, copied: false };

  publish({ root: from, themes: nodePath.join(from, 'themes') }, to, [THEME]);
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
  const root = nodePath.resolve(options.root || process.cwd());
  const output = nodePath.resolve(options.output || nodePath.join(root, 'assets'));
  if (root === PACKAGE_ROOT || fileSystem.existsSync(nodePath.join(root, SITE_DIRECTORY))) {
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
