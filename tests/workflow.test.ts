import { expect, test } from 'bun:test';
import { Workflow } from '../src/workflow.ts';

function result(toolName: string, input: Record<string, unknown>, text = '', isError = false) {
  return { toolName, input, isError, content: [{ type: 'text', text }] };
}

test('reads establish a stack quietly and only surface new languages; edits announce a phase once', () => {
  const workflow = new Workflow();
  expect(workflow.observe(result('read', { path: 'src/one.ts:10-15' }))).toBeUndefined();
  expect(workflow.snapshot()).toBe('typescript');
  expect(workflow.observe(result('read', { path: 'src/two.ts' }))).toBeUndefined();
  expect(workflow.observe(result('read', { path: 'core.rs' }))).toBe('rust');
  expect(workflow.observe(result('read', { path: 'src/three.ts' }))).toBeUndefined();
  expect(workflow.observe(result('write', { path: '[src/four.ts#d3a7]', content: 'npm publish' }))).toMatch(/typescript.*edit/);
  expect(workflow.observe(result('edit', { path: 'src/one.ts' }))).toBeUndefined();
  expect(workflow.snapshot().split(' ')).toEqual(expect.arrayContaining(['typescript', 'rust', 'edit']));
  expect(new Workflow().snapshot()).toBe('');
});

test('raw hashline edits cover every header and move, never body text or internal URLs', () => {
  const workflow = new Workflow();
  const input = `*** Begin Patch
[lib/hidden#name.swift#B0A1]
PUT 1.=1:
+[not-a-header.py#F0AB]
+MV ignored.sql
[ui/panel.tsx#efa5]
MV "client/new panel.vue"
[local://scratch.rs#CDEF]
REM
*** End Patch`;
  const query = workflow.observe(result('edit', { input }, 'error: ** BUILD FAILED **'));
  expect(query?.split(' ')).toEqual(expect.arrayContaining(['swift', 'typescript', 'react', 'vue', 'web', 'edit']));
  expect(query).not.toMatch(/hidden|panel|scratch|rust|python|sql|failure|build/);
  expect(workflow.snapshot()).toBe(query!);
});

test('failed file actions, remote paths and command-looking output cannot establish a workflow', () => {
  const workflow = new Workflow();
  for (const event of [
    result('edit', { input: '[secret.swift#1234]' }, '', true),
    result('read', { path: 'file.py' }, 'typescript', true),
    result('write', { path: 'agent://helper/output.rs' }),
    result('read', { path: 'skill://foo/file.ts' }),
    result('grep', { path: 'app.ts' }, 'npm run build\n[exit code 1]'),
    result('bash', { command: `printf '%s' 'go test && npm publish'` }, 'BUILD FAILED'),
    result('bash', { command: 'cat <<EOF\ncargo test\nEOF' }),
    result('bash', { command: 'xcodebuild -showBuildSettings' }),
    result('bash', { command: 'npm publish --dry-run' }),
    result('bash', { command: 'git status' }, 'error: file.ts', true),
  ]) expect(workflow.observe(event)).toBeUndefined();
  expect(workflow.snapshot()).toBe('');
});

test('shell failures break through once; recovery drops stale failure and keeps the stack', () => {
  const workflow = new Workflow();
  const input = { command: 'cd private && CI=1 /bin/cargo build --package private' };
  expect(workflow.observe(result('bash', input))).toMatch(/rust.*build/);
  const failure = workflow.observe(result('bash', input, 'private output\n\n[exit code 101]'));
  expect(failure).toMatch(/rust.*build.*failure/);
  expect(failure).not.toContain('private');
  expect(workflow.observe(result('bash', input, 'different reason', true))).toBeUndefined();
  expect(workflow.observe(result('bash', input, '(no output, exit code 0)'))).toBeUndefined();
  expect(workflow.snapshot()).not.toContain('failure');
  expect(workflow.observe({ ...result('bash', input), details: { exitCode: 1 } })).toContain('failure');
  expect(workflow.observe(result('bash', { command: 'cargo test --lib' }))).toMatch(/rust.*test/);
  expect(workflow.observe(result('bash', { command: 'cargo test another_case' }))).toBeUndefined();
  expect(workflow.snapshot()).not.toMatch(/build|failure|private|another_case/);
});

test('a failed guard does not promote the release it guarded', () => {
  const workflow = new Workflow();
  const input = { command: 'npm test && npm publish' };
  expect(workflow.observe(result('bash', input, '[exit code 1]\nfirst error'))).toMatch(/test.*failure/);
  expect(workflow.snapshot()).not.toContain('release');
  expect(workflow.observe(result('bash', input))).toContain('release');
  expect(workflow.observe(result('bash', { command: 'npm publish' }))).toBeUndefined();
});

test('tool-specific actions survive flag values, wrappers and piped build failures', () => {
  const workflow = new Workflow();
  const build = { command: 'xcrun xcodebuild -scheme "Private App" build | tee log' };
  expect(workflow.observe(result('bash', build, '** BUILD FAILED **'))).toMatch(/xcodebuild.*build.*failure/);
  expect(workflow.observe(result('bash', { command: 'xcodebuild -scheme Example test' }))).toMatch(/xcodebuild.*test/);
  expect(workflow.observe(result('bash', { command: 'xcodebuild -scheme Example archive' }))).toMatch(/xcodebuild.*release/);
  expect(workflow.observe(result('bash', { command: 'npx wrangler pages deploy dist' }))).toMatch(/cloudflare.*deploy/);
  expect(workflow.snapshot()).not.toMatch(/Private|Example|dist/);
});

test('todo transitions follow the active task, not pending, closed, or viewed tasks', () => {
  const workflow = new Workflow();
  const list = [{ phase: 'Implementation', items: ['Add private widget'] }, { phase: 'Release', items: ['Deploy widget'] }];
  expect(workflow.observe(result('todo', { op: 'init', list }))).toContain('edit');
  expect(workflow.snapshot()).not.toContain('release');
  const summary = 'Remaining items (2):\n  - Private cases [in_progress] (Verification)\n  - Deploy widget [pending] (Release)';
  expect(workflow.observe(result('todo', { op: 'done', task: 'Add private widget' }, summary))).toContain('test');
  expect(workflow.observe(result('todo', { op: 'view' }, '  - Deploy [in_progress] (Release)'))).toBeUndefined();
  expect(workflow.observe(result('todo', { op: 'start', task: 'Deploy private widget' }, '', true))).toBeUndefined();
  expect(workflow.snapshot()).not.toMatch(/private|widget|release/i);
  expect(workflow.observe(result('todo', { op: 'start', task: 'Deploy private widget' }))).toContain('release');
  expect(workflow.observe(result('todo', { op: 'done', task: 'Run tests' }, 'Remaining items: none.'))).toBeUndefined();
});

test('rebuild context evicts cold languages, not frequently used ones', () => {
  const workflow = new Workflow();
  for (const path of ['old.swift', 'main.ts', 'lib.rs', 'app.kt', 'main.py', 'extra.ts', 'db.sql', 'main.java', 'main.php', 'main.lua']) {
    workflow.observe(result('read', { path }));
  }
  expect(workflow.snapshot()).not.toContain('swift');
  expect(workflow.snapshot()).toContain('typescript');
  expect(workflow.snapshot()).toContain('lua');
});

test('a successful shell status does not establish that a fallback ran', () => {
  const workflow = new Workflow();
  expect(workflow.observe(result('bash', { command: 'test -f marker || npm publish' }))).toBeUndefined();
  expect(workflow.snapshot()).toBe('');
});
