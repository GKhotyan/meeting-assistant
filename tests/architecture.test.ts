import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import type { PluginManifest } from '../src/plugin-sdk';
import * as jiraHost from '../src/plugins/jira';
import { createBuiltInPlugins } from '../src/plugins';

const root = resolve('.');
const pluginsDir = join(root, 'src/plugins');
const publicDir = join(root, 'public');
const builtBundles = join(publicDir, 'plugins');

function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return path === builtBundles ? [] : sourceFiles(path);
        return /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) ? [path] : [];
    });
}

function readSource(file: string) {
    return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
}

function visitTree(node: ts.Node, visit: (node: ts.Node) => void) {
    visit(node);
    ts.forEachChild(node, child => visitTree(child, visit));
}

function literalProperties(file: string, name: string) {
    const declarations: ts.VariableDeclaration[] = [];
    visitTree(readSource(file), node => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
            declarations.push(node);
    });
    assert.equal(declarations.length, 1, `${file}: expected one ${name} declaration`);
    const value = declarations[0].initializer;
    assert.ok(value && ts.isObjectLiteralExpression(value), `${file}: ${name} must be an explicit object`);

    const entries = new Map<string, ts.Expression>();
    for (const property of value.properties) {
        assert.ok(ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)),
            `${file}: ${name} must contain explicit entries`);
        const key = property.name.text;
        assert.ok(!entries.has(key), `${file}: duplicate ${name} entry ${key}`);
        entries.set(key, property.initializer);
    }
    return entries;
}

function httpAssets() {
    return new Map([...literalProperties(join(root, 'src/server/app.ts'), 'assets')].map(([url, value]) => {
        assert.ok(ts.isStringLiteral(value), `HTTP asset ${url} must have a literal path`);
        return [url, value.text];
    }));
}

test('built-in plugin manifests match the server registry, browser builds, loaders and HTTP assets', async () => {
    const directories = readdirSync(pluginsDir, { withFileTypes: true }).filter(entry => entry.isDirectory());
    const registered = new Map<string, PluginManifest>();
    for (const { manifest } of createBuiltInPlugins()) {
        assert.ok(!registered.has(manifest.id), `Duplicate server plugin ${manifest.id}`);
        registered.set(manifest.id, manifest);
    }

    const expectedBuilds: [string, string][] = [];
    const expectedLoaders = new Map<string, string>();
    const expectedAssets = new Map<string, string>();
    for (const { name } of directories) {
        const path = join(pluginsDir, name, 'manifest.ts');
        assert.ok(existsSync(path), `${name}: missing manifest.ts`);
        // Test discovery loads only manifests from the local source tree.
        const { manifest } = await import(pathToFileURL(path).href) as { manifest: PluginManifest };
        assert.equal(manifest.id, name, `${name}: manifest ID must match its directory`);
        assert.deepEqual(registered.get(name), manifest, `${name}: missing or mismatched server registration`);
        registered.delete(name);

        const entry = `src/plugins/${name}/frontend/index.js`;
        const hasUI = manifest.uiContributions.length > 0;
        assert.equal(existsSync(join(root, entry)), hasUI, `${name}: frontend entry must match manifest UI contributions`);
        if (!hasUI) continue;

        const asset = `plugins/${name}.js`;
        expectedBuilds.push([entry, 'public/' + asset]);
        expectedLoaders.set(name, '/' + asset);
        expectedAssets.set('/' + asset, asset);
    }
    assert.deepEqual([...registered.keys()], [], 'Server registry contains plugins without a matching source manifest');

    const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { scripts: { build: string } };
    const pluginBuilds = scripts.build.split('&&').filter(command => /(?:src|public)\/plugins\//.test(command))
        .map(command => {
            const [tool, ...args] = command.trim().split(/\s+/);
            const entries = args.filter(arg => arg.startsWith('src/plugins/'));
            const outputs = args.filter(arg => arg.startsWith('--outfile='));
            const formats = args.filter(arg => arg.startsWith('--format='));
            assert.ok(tool === 'esbuild' && args.includes('--bundle') && entries.length === 1 && outputs.length === 1,
                `Expected a single plugin entry and output in ${command.trim()}`);
            assert.deepEqual(formats, ['--format=esm'], `${entries[0]} must be bundled as ESM`);
            return [entries[0], outputs[0].slice('--outfile='.length)];
        });
    assert.deepEqual(pluginBuilds.sort(), expectedBuilds.sort(), 'Plugin build commands must bundle each local entry as ESM');

    const loaders = new Map([...literalProperties(join(publicDir, 'core/plugins.js'), 'loaders')].map(([id, value]) => {
        assert.ok(ts.isArrowFunction(value) && ts.isCallExpression(value.body) &&
            value.body.expression.kind === ts.SyntaxKind.ImportKeyword && value.body.arguments.length === 1 &&
            ts.isStringLiteral(value.body.arguments[0]), `${id}: loader must import a fixed URL`);
        return [id, value.body.arguments[0].text];
    }));
    assert.deepEqual(loaders, expectedLoaders, 'Browser loaders must match the plugin manifests and bundles');

    const pluginAssets = new Map([...httpAssets()].filter(([url, path]) =>
        url.startsWith('/plugins/') || path.startsWith('plugins/')));
    assert.deepEqual(pluginAssets, expectedAssets, 'HTTP allowlist must serve exactly the declared plugin bundles');
});

function moduleSpecifier(node: ts.Node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
    if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
        return node.moduleReference.expression;
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) return node.arguments[0];
}

function resolveRelativeModule(file: string, specifier: string) {
    const base = resolve(dirname(file), specifier);
    const extensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts', '.mjs', '.cjs'];
    const candidates = [
        base,
        base.replace(/\.([cm]?)js$/, '.$1ts'),
        ...extensions.map(extension => base + extension),
        ...extensions.map(extension => join(base, 'index' + extension)),
    ];
    return candidates.find(path => existsSync(path) && statSync(path).isFile());
}

test('source, fixtures and build inputs stay independent of the former Zoom module paths', () => {
    const files = [
        ...sourceFiles(join(root, 'src')), ...sourceFiles(join(root, 'tests')), ...sourceFiles(publicDir),
        'browser-entry.ts', 'package.json', 'tsconfig.json', 'Dockerfile', '.github/workflows/ci.yml',
        ...readdirSync('scripts', { withFileTypes: true }).filter(entry => entry.isFile()).map(entry => join('scripts', entry.name)),
    ];
    for (const file of files)
        assert.doesNotMatch(readFileSync(file, 'utf8'), /\bthird-party[\\/]vexa\b/i, file);
});

test('module boundaries and import cycles include CommonJS, TypeScript and browser imports', () => {
    const graph = new Map<string, string[]>();
    const assets = httpAssets();
    for (const file of [join(root, 'browser-entry.ts'), ...sourceFiles(join(root, 'src')), ...sourceFiles(publicDir)]) {
        const name = relative(root, file).split('\\').join('/');
        const publicScript = name.startsWith('public/');
        const captureScript = name === 'browser-entry.ts' || name.startsWith('src/worker/capture/');
        const pluginScript = name.startsWith('src/plugins/') && /\.[cm]?jsx?$/.test(name);
        const edges: string[] = [];
        visitTree(readSource(file), node => {
            const specifier = moduleSpecifier(node);
            if (!specifier) return;
            if (publicScript || pluginScript || captureScript)
                assert.ok(ts.isStringLiteralLike(specifier), `${name}: browser imports must use a literal module specifier`);
            if (!ts.isStringLiteralLike(specifier)) return;

            const spec = specifier.text;
            if (publicScript) {
                assert.ok(spec.startsWith('.') || spec.startsWith('/') && !spec.startsWith('//'),
                    `${name}: browser import must use a local URL: ${spec}`);
                const url = posix.resolve('/', posix.dirname(name.slice('public/'.length)), spec);
                const asset = assets.get(url);
                assert.ok(asset, `${name}: browser import is missing from the HTTP allowlist: ${url}`);
                const target = resolve(publicDir, asset);
                assert.ok(target.startsWith(publicDir + sep) && /\.[cm]?js$/.test(target) &&
                    (target.startsWith(builtBundles + sep) || existsSync(target)),
                    `${name}: unresolved browser import ${url}`);
                edges.push(target);
                return;
            }

            if (pluginScript) assert.ok(spec.startsWith('.'), `${name}: plugin browser import must be relative: ${spec}`);
            if (captureScript) assert.ok(spec.startsWith('.'), `${name}: capture import must be relative: ${spec}`);
            if (!spec.startsWith('.')) return;
            const target = resolveRelativeModule(file, spec);
            assert.ok(target, `${name}: unresolved ${spec}`);
            edges.push(target);
            assertBoundary(name, relative(root, target).split('\\').join('/'));
        });
        graph.set(file, edges);
    }

    const jiraEntry = join(pluginsDir, 'jira/index.ts');
    const jiraModules = new Set(['index.ts', 'client.ts', 'project.ts', 'saved-issues.ts', 'transcript.ts'].map(name => join(pluginsDir, 'jira', name)));
    for (const file of jiraModules) {
        for (const dep of graph.get(file) ?? [])
            assert.ok(jiraModules.has(dep) || dep.startsWith(join(root, 'src/plugin-sdk') + sep),
                `${jiraEntry} must remain independent of Jira lifecycle and meeting workflows: ${dep}`);
    }

    const active = new Set<string>();
    const done = new Set<string>();
    function check(file: string, path: string[]) {
        assert.ok(!active.has(file), 'Import cycle: ' + [...path, file].map(p => relative(root, p)).join(' -> '));
        if (done.has(file)) return;
        active.add(file);
        for (const edge of graph.get(file) ?? []) check(edge, [...path, file]);
        active.delete(file);
        done.add(file);
    }
    for (const file of graph.keys()) check(file, []);
});

function assertBoundary(file: string, dependency: string) {
    const name = file.replace(/^src\//, '');
    const dep = dependency.replace(/^src\//, '');
    if (file === 'browser-entry.ts' || name.startsWith('worker/capture/'))
        assert.ok(dependency.startsWith('src/worker/capture/'), `${file} imports outside browser capture: ${dependency}`);
    if (name.startsWith('infrastructure/browser/'))
        assert.ok(dep.startsWith('infrastructure/'), `${file} imports outside infrastructure: ${dependency}`);
    if (name.startsWith('core/'))
        assert.ok(!/^(plugins|plugin-manager|server|worker)\//.test(dep) && (!dep.startsWith('infrastructure/') || dep === 'infrastructure/security/redact.ts') && !/^providers\/(stt\/(?!types)|llm\/(?!types)|meeting)/.test(dep), `${file} imports forbidden ${dependency}`);
    if (name.startsWith('plugin-sdk/'))
        assert.ok(dependency.startsWith('src/plugin-sdk/'), `${file} must remain self-contained: ${dependency}`);
    if (name.startsWith('plugins/') && name !== 'plugins/index.ts') {
        const own = name.split('/')[1];
        assert.ok(dependency.startsWith('src/plugin-sdk/') || dependency.startsWith('src/plugins/' + own + '/'),
            `${file} imports internals: ${dependency}`);
    }
    if (name.startsWith('server/') && dep.startsWith('plugins/jira/'))
        assert.equal(dep, 'plugins/jira/index.ts', `${file} must use the public Jira entry point`);
    if (name === 'server/jira-project-reader.ts')
        assert.ok(dep === 'plugins/jira/index.ts' || dep.startsWith('plugin-sdk/'), `${file} imports forbidden ${dependency}`);
    if (name.startsWith('server/') && dep.startsWith('plugins/screen-ocr/'))
        assert.equal(dep, 'plugins/screen-ocr/index.ts', `${file} must use the public Screen OCR entry point`);
    if (name.startsWith('server/') && dep.startsWith('plugins/ai-screen-analysis/'))
        assert.equal(dep, 'plugins/ai-screen-analysis/index.ts', `${file} must use the public AI Screen Analysis entry point`);
    if (name.startsWith('providers/'))
        assert.ok(!/^(server|worker|plugins|plugin-manager)\//.test(dep) && !/^core\/(?!meetings\/types)/.test(dep), `${file} imports orchestration: ${dependency}`);
    const sttProvider = /^providers\/stt\/([^/]+)\//.exec(name);
    const sttDependency = /^providers\/stt\/([^/]+)\//.exec(dep);
    if (sttProvider && sttDependency)
        assert.equal(sttProvider[1], sttDependency[1], `${file} imports another STT provider: ${dependency}`);
}

test('Jira host integration exposes only stateless read helpers and excludes lifecycle dependencies', () => {
    assert.deepEqual(Object.keys(jiraHost).sort(), [
        'jiraRedactor', 'parseConnection', 'readJiraMeetingIssuesV1', 'readJiraProjectLinkV1', 'requestJiraRead', 'siteUrl', 'transcriptKeys', 'transcriptMentions',
    ]);
    assert.throws(() => assertBoundary('src/server/jira-project-reader.ts', 'src/plugins/jira/client.ts'));
    assert.throws(() => assertBoundary('src/server/jira-project-reader.ts', 'src/plugins/index.ts'));
    assert.throws(() => assertBoundary('src/plugins/another/backend.ts', 'src/plugins/jira/index.ts'));
    assert.throws(() => assertBoundary('src/plugin-sdk/jira-project-reader.ts', 'src/plugins/jira/index.ts'));
});
