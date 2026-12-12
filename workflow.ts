import { fileSignals } from './project.ts';

interface Result {
  toolName: string;
  input: Record<string, unknown>;
  isError: boolean;
  content: readonly { type: string; text?: string }[];
  details?: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function* targets({ toolName, input, details }: Result): Generator<unknown> {
  yield input.path ?? input.file_path;
  if (Array.isArray(input.paths)) yield* input.paths;
  if (toolName === 'read' || toolName === 'write') return;

  // Prefer committed file metadata when present. Raw hashline calls otherwise
  // arrive as { input: "*** Begin Patch..." } without a normalized path.
  if (record(details) && Array.isArray(details.perFileResults)) {
    for (const file of details.perFileResults) {
      if (!record(file) || file.isError) continue;
      yield file.path;
      yield file.move;
    }
    return;
  }
  if (record(details)) {
    yield details.path;
    yield details.move;
  }
  if (Array.isArray(input.edits)) {
    for (const edit of input.edits) {
      if (!record(edit)) continue;
      yield edit.path;
      yield edit.rename;
    }
  }
  const patch = input.input ?? input.patch;
  if (typeof patch !== 'string') return;
  // Body rows start with '+'. Never scan their contents for paths or commands.
  for (const match of patch.matchAll(/^(\[.+#[\da-fA-F]{4}\]|(?:MV |\*\*\* (?:Add File|Update File|Delete File|Move to): |@@:open )(.+))$/gm)) {
    yield match[2]?.replace(/^"(.*)"$/, '$1') ?? match[1];
  }
}

const stackLimit = 8;

function pathStack(path: unknown) {
  if (typeof path === 'string') return fileSignals(path.replace(/^\[(.+)#[\da-fA-F]{4}\]$/, '$1'));
}

function fileStack(event: Result): string | undefined {
  const { input, toolName } = event;
  if ((toolName === 'read' || toolName === 'write') && !Array.isArray(input.paths)) {
    return pathStack(input.path ?? input.file_path);
  }
  const signals = new Set<string>();
  for (const path of targets(event)) {
    const signal = pathStack(path);
    if (signal) for (const word of signal.split(' ')) signals.add(word);
  }
  return [...signals].slice(-stackLimit).join(' ');
}

const edit = 'edit implementation';
const test = 'test testing';
const release = 'release deploy';

// Match executable and action, not words occurring in arbitrary arguments.
const commands: readonly [RegExp, string, string][] = [
  [/^xcodebuild\b.*\s(?:archive|-exportArchive)\b/, 'apple xcode xcodebuild', release],
  [/^xcodebuild\b.*\stest(?:-without-building)?\b/, 'apple xcode xcodebuild', test],
  [/^xcodebuild\b(?!.*\s-(?:show|list|version))/, 'apple xcode xcodebuild', 'build'],
  [/^swift test\b/, 'swift swiftpm', test],
  [/^swift build\b/, 'swift swiftpm', 'build'],
  [/^cargo (?:test|nextest run)\b/, 'rust cargo', test],
  [/^cargo (?:build|check|clippy)\b/, 'rust cargo', 'build'],
  [/^cargo publish\b/, 'rust cargo', release],
  [/^go test\b/, 'go golang', test],
  [/^go build\b/, 'go golang', 'build'],
  [/^(?:pytest|python[\d.]* -m pytest)\b/, 'python pytest', test],
  [/^python[\d.]* -m unittest\b/, 'python unittest', test],
  [/^(?:gradlew?|mvnw?) (?:clean )?(?:test|check|verify)\b/, 'java', test],
  [/^(?:gradlew?|mvnw?) (?:clean )?(?:build|assemble\w*|package)\b/, 'java', 'build'],
  [/^dotnet test\b/, 'dotnet', test],
  [/^dotnet build\b/, 'dotnet', 'build'],
  [/^playwright test\b/, 'playwright', test],
  [/^(?:vitest|jest|cypress run)\b/, 'javascript', test],
  [/^bun (?:run )?(?:test|e2e)\b/, 'bun javascript', test],
  [/^(?:npm|pnpm|yarn|deno) (?:run )?(?:test|e2e)\b/, 'javascript', test],
  [/^(?:(?:bun|npm|pnpm|yarn) (?:run )?)?(?:tsc|typecheck)\b/, 'typescript', 'build'],
  [/^(?:bun|npm|pnpm|yarn|vite|next) (?:run )?build\b/, 'javascript', 'build'],
  [/^(?:bun|npm|pnpm|yarn) (?:run )?(?:publish|deploy|release)\b/, 'javascript', release],
  [/^wrangler (?:pages )?deploy\b/, 'cloudflare workers', release],
  [/^fastlane (?:ios )?(?:pilot|upload_to_testflight)\b/, 'fastlane testflight', release],
  [/^fastlane (?:ios |android )?(?:beta|release|deploy|deliver)\b/, 'fastlane', release],
  [/^docker (?:compose )?build\b/, 'docker', 'build'],
  [/^docker push\b/, 'docker', release],
  [/^(?:ctest|make (?:test|check))\b/, '', test],
  [/^(?:cmake --build\b|make(?: (?:all|build))?$)/, '', 'build'],
  [/^gh release create\b/, 'github', release],
  [/^(?:git push .*--tags|make (?:deploy|release|publish))\b/, '', release],
];

function shell(event: Result) {
  const raw = event.input.command;
  if (typeof raw !== 'string') return;
  // Limit parsing to simple invocations. Mask quoted data before splitting
  // chains, and don't treat heredoc bodies or command substitutions as steps.
  const command = raw.slice(0, 8192).replace(/\\\r?\n/g, ' ')
    .replace(/'[^']*'|"(?:\\.|[^"\\])*"|`[^`]*`|(?:^|\s)#[^\n]*/g, ' _ ')
    .split(/<<|\$\(/, 1)[0];
  let action: typeof commands[number] | undefined;
  let failed = event.isError || (record(event.details) && typeof event.details.exitCode === 'number' && event.details.exitCode !== 0);
  // An OR fallback may never have executed, even on a successful exit.
  for (const step of command.split('||', 1)[0].split(/&&|[;\n|]/)) {
    const call = step.trim().replace(/\s+/g, ' ')
      .replace(/^(?:(?:\w+=\S*|env|command|xcrun|npx|bunx|uv run|bundle exec) )+/, '')
      .replace(/^[^ ]*\//, '');
    if (/(?:^| )--(?:help|version|dry-run)\b/.test(call)) continue;
    const match = commands.find(([pattern]) => pattern.test(call));
    if (!match) continue;
    if (!action && !failed) {
      failed = event.content.some(({ type, text }) => type === 'text' && text &&
        /^(?:\[exit code [1-9]\d*\]|exit code[: ]+[-]?[1-9]\d*\s*$|(?:Command )?exited with code [1-9]\d*|\*\* (?:BUILD|TEST|ARCHIVE) FAILED \*\*|BUILD FAILED|error TS\d+:|error: could not compile)/im.test(text));
    }
    action = match;
    // A nonzero status need not have reached the next guarded step.
    if (failed) break;
  }
  if (action) return { stack: action[1], phase: action[2], failed };
}

function taskPhase(label: unknown): string | undefined {
  if (typeof label !== 'string') return;
  const task = label.trim();
  if (/^(?:run )?(?:(?:unit|integration|regression|smoke|e2e) )?(?:tests?|testing|verify|verification|validate|validation|checks?)\b/i.test(task)) return test;
  if (/^(?:ship|release|publish|deploy|deployment|upload|testflight)\b/i.test(task)) return release;
  if (/^(?:build|compile|compilation)\b/i.test(task)) return 'build';
  if (/^(?:edit|implement|implementation|refactor|fix)\b/i.test(task)) return edit;
  if (/^(?:review|audit|inspect)\b/i.test(task)) return 'review';
}

function todoPhase({ input, content }: Result): string | undefined {
  if (input.op === 'view') return;
  // `done` names the closed task, not the next one. Only the active row
  // in the native todo summary can speak for an automatic transition.
  for (const part of content) {
    if (part.type !== 'text' || !part.text) continue;
    const active = /^  - (.+) \[in_progress\] \((.+)\)$/m.exec(part.text);
    if (active) return taskPhase(active[1]) ?? taskPhase(active[2]);
  }
  if (input.op === 'start') return taskPhase(input.task) ?? taskPhase(input.phase);
  if (input.op === 'init') {
    const first = Array.isArray(input.list) ? input.list[0] : input;
    if (record(first) && Array.isArray(first.items)) return taskPhase(first.items[0]) ?? taskPhase(first.phase);
  }
}

/** One branch and working directory. Retain vocabulary only, never event data. */
export class Workflow {
  private recent = new Set<string>();
  private phase = '';
  private failed = false;

  observe(event: Result): string | undefined {
    if (event.toolName === 'bash') {
      const action = shell(event);
      if (action) return this.advance(action.stack, action.phase, action.failed);
    } else if (!event.isError) {
      switch (event.toolName) {
        case 'todo': {
          const phase = todoPhase(event);
          if (phase) return this.advance('', phase);
          break;
        }
        case 'read': case 'write': case 'edit': case 'apply_patch': {
          const stack = fileStack(event);
          if (stack) return this.advance(stack, event.toolName === 'read' ? undefined : edit);
        }
      }
    }
  }

  private advance(stack: string, phase?: string, failed = false): string | undefined {
    const baseline = this.recent.size === 0;
    let changed = false;
    const words = stack ? stack.split(' ') : [];
    for (const word of words) {
      if (!this.recent.delete(word)) changed = true;
      this.recent.add(word);
    }
    while (this.recent.size > stackLimit) this.recent.delete(this.recent.values().next().value!);
    if (!phase) return changed && !baseline ? stack : undefined;
    const hint = changed || phase !== this.phase || (failed && !this.failed);
    this.phase = phase;
    this.failed = failed;
    if (hint) return this.query(stack);
  }

  snapshot(): string {
    return this.query('');
  }

  private query(stack: string) {
    return `${stack || [...this.recent].join(' ')} ${this.phase}${this.failed ? ' failure debugging' : ''}`.trim();
  }
}
