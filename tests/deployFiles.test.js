// The deploy scripts upload SERVER_FILES (deploy_files.py). On 2026-11-15 the list lacked
// rateLimit.js, which signaling.js imports, and the Oracle server crash-looped for 57 hours.
// This test keeps the list and server.js's real imports in step. Run: npm test (in server/)
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The list in deploy_files.py, read as text (no Python needed to run the tests). */
function serverFiles() {
    const py = fs.readFileSync(path.join(dir, 'deploy_files.py'), 'utf8');
    const m = py.match(/^SERVER_FILES = \[([^\]]*)\]/m);
    assert.ok(m, 'SERVER_FILES not found in deploy_files.py');
    return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
}

/** Every local module server.js loads at run time, through any depth of imports. */
function importClosure(entry) {
    const seen = new Set();
    const todo = [entry];
    while (todo.length) {
        const file = todo.pop();
        if (seen.has(file)) continue;
        seen.add(file);
        const src = fs.readFileSync(path.join(dir, file), 'utf8');
        for (const line of src.split(/\r?\n/)) {
            if (/^\s*(\*|\/\*|\/\/)/.test(line)) continue; // comments and JSDoc types
            for (const m of line.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g)) {
                if (m[1].endsWith('.d.ts')) continue;
                todo.push(path.relative(dir, path.join(dir, path.dirname(file), m[1])).split(path.sep).join('/'));
            }
        }
    }
    return [...seen];
}

describe('deploy file list', () => {
    it('uploads every module server.js loads', () => {
        const listed = new Set(serverFiles());
        const missing = importClosure('server.js').filter((f) => !listed.has(f));
        assert.deepEqual(missing, [], `add to SERVER_FILES in deploy_files.py: ${missing.join(', ')}`);
    });

    it('lists only files that exist, and package.json', () => {
        const files = serverFiles();
        assert.ok(files.includes('package.json'));
        for (const f of files) assert.ok(fs.existsSync(path.join(dir, f)), f);
    });

    it('both deploy scripts use the shared list', () => {
        for (const script of ['deploy_oracle.py', 'deploy_gcp.py']) {
            const py = fs.readFileSync(path.join(dir, script), 'utf8');
            assert.match(py, /SERVER_FILES = deploy_files\.SERVER_FILES/, script);
            assert.match(py, /deploy_files\.check_server_files\(script_dir\)/, script);
            assert.match(py, /deploy_files\.verify_command\(\)/, script);
        }
    });
});
