import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, relative, dirname } from 'node:path';
import ts from 'typescript';
const root = resolve('src');
const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
test('module boundaries and all static import cycles (including type imports) are checked', () => {
    const graph = new Map<string, string[]>();
    for (const file of files(root)) {
        const name = relative(root, file).replaceAll('\\', '/'), source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true), edges: string[] = [];
        function visit(node: ts.Node) {
            let spec: string | undefined;
            if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier))
                spec = node.moduleSpecifier.text;
            if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0]))
                spec = node.arguments[0].text;
            if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal))
                spec = node.argument.literal.text;
            if (spec?.startsWith('.')) {
                const base = resolve(dirname(file), spec), target = [base + '.ts', join(base, 'index.ts')].find(existsSync);
                assert.ok(target, `${name}: unresolved ${spec}`);
                const dep = relative(root, target!).replaceAll('\\', '/');
                edges.push(target!);
                if (name.startsWith('core/'))
                    assert.ok(!/^(plugins|plugin-manager|server|worker)\//.test(dep) && (!dep.startsWith('infrastructure/') || dep === 'infrastructure/security/redact.ts') && !/^providers\/(stt\/(?!types)|llm\/(?!types)|meeting)/.test(dep), `${name} imports forbidden ${dep}`);
                if (name.startsWith('plugin-sdk/'))
                    assert.ok(dep.startsWith('plugin-sdk/'), `${name} must remain self-contained: ${dep}`);
                if (name.startsWith('plugins/') && name !== 'plugins/index.ts') {
                    const own = name.split('/')[1];
                    assert.ok(dep.startsWith('plugin-sdk/') || dep.startsWith('plugins/' + own + '/'), `${name} imports internals: ${dep}`);
                }
                if (name.startsWith('server/') && dep.startsWith('plugins/screen-ocr/'))
                    assert.equal(dep, 'plugins/screen-ocr/index.ts', `${name} must use the public Screen OCR entry point`);
                if (name.startsWith('server/') && dep.startsWith('plugins/ai-screen-analysis/'))
                    assert.equal(dep, 'plugins/ai-screen-analysis/index.ts', `${name} must use the public AI Screen Analysis entry point`);
                if (name.startsWith('providers/'))
                    assert.ok(!/^(server|worker|plugins|plugin-manager)\//.test(dep) && !/^core\/(?!meetings\/types)/.test(dep), `${name} imports orchestration: ${dep}`);
                const sttProvider = /^providers\/stt\/([^/]+)\//.exec(name);
                const sttDependency = /^providers\/stt\/([^/]+)\//.exec(dep);
                if (sttProvider && sttDependency)
                    assert.equal(sttProvider[1], sttDependency[1], `${name} imports another STT provider: ${dep}`);
            }
            ts.forEachChild(node, visit);
        }
        visit(source);
        graph.set(file, edges);
    }
    const active = new Set<string>(), done = new Set<string>();
    function check(file: string, path: string[]) { assert.ok(!active.has(file), 'Import cycle: ' + [...path, file].map(p => relative(root, p)).join(' -> ')); if (done.has(file))
        return; active.add(file); for (const edge of graph.get(file) ?? [])
        check(edge, [...path, file]); active.delete(file); done.add(file); }
    for (const file of graph.keys())
        check(file, []);
});
