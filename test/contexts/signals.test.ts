import { describe, it, expect, beforeAll, afterAll } from '../support/harness.ts';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mock } from 'node:test';
import { createSignalSource, parseCwds, parseListeningPorts, parseRemoteUrl } from '../../src/contexts/signals.ts';

describe('parsers', () => {
  it('ssh_and_https_remotes_become_host_slash_owner_slash_repo', () => {
    expect(parseRemoteUrl('git@github.com:Owner/Repo.git\n')).toBe('github.com/owner/repo');
    expect(parseRemoteUrl('https://github.com/Owner/Repo.git')).toBe('github.com/owner/repo');
    expect(parseRemoteUrl('nonsense')).toBeNull();
  });
  it('lsof_listen_output_yields_pid_port_pairs', () => {
    const out = 'p100\nn*:3000\nn[::1]:3000\np200\nn127.0.0.1:5432\n';
    expect(parseListeningPorts(out)).toEqual([
      { pid: 100, port: 3000 }, { pid: 100, port: 3000 }, { pid: 200, port: 5432 },
    ]);
  });
  it('lsof_cwd_output_yields_pid_to_directory', () => {
    expect([...parseCwds('p100\nfcwd\nn/work/tala\n')]).toEqual([[100, '/work/tala']]);
  });
});

describe('createSignalSource', () => {
  let dir: string;
  let repo: string;
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'mc-signals-')));
    repo = join(dir, 'proj');
    mkdirSync(join(repo, 'src', 'deep'), { recursive: true });
    mkdirSync(join(repo, '.vercel'), { recursive: true });
    mkdirSync(join(repo, 'supabase', '.temp'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:acme/proj.git'], { cwd: repo });
    writeFileSync(join(repo, '.vercel', 'project.json'), JSON.stringify({ projectName: 'proj-web' }));
    writeFileSync(join(repo, 'supabase', '.temp', 'project-ref'), 'abcdef123\n');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('folder_is_the_git_root_of_a_subdirectory', async () => {
    const s = createSignalSource();
    expect(await s.folderRoot(join(repo, 'src', 'deep'))).toBe(repo);
  });
  it('folder_falls_back_to_cwd_outside_a_repository', async () => {
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    expect(await createSignalSource().folderRoot(plain)).toBe(plain);
  });
  it('patterns_come_from_git_remote_vercel_and_supabase', async () => {
    const found = await createSignalSource().patterns(repo);
    expect(found).toContain('github.com/acme/proj');
    expect(found).toContain('vercel.com/*/proj-web');
    expect(found).toContain('supabase.com/dashboard/project/abcdef123');
  });
  it('a_removed_project_folder_has_no_signals_or_recurring_git_warnings', async () => {
    const warning = mock.method(console, 'warn', () => {});
    try {
      expect(await createSignalSource().patterns(join(dir, 'removed'))).toEqual([]);
      expect(warning.mock.callCount()).toBe(0);
    } finally {
      warning.mock.restore();
    }
  });
  it('other_names_of_a_project_come_from_its_package_vercel_and_supabase_config', async () => {
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: '@acme/proj-cli' }));
    writeFileSync(join(repo, 'supabase', 'config.toml'), '# local\nproject_id = "proj-db"\n[api]\nport = 54321\n');
    expect([...(await createSignalSource().aliases(repo))].sort()).toEqual(['proj-cli', 'proj-db', 'proj-web']);
  });
  it('a_folder_without_those_files_has_no_other_names', async () => {
    const bare = join(dir, 'bare');
    mkdirSync(bare);
    expect(await createSignalSource().aliases(bare)).toEqual([]);
  });
  it('results_are_cached_for_60_seconds', async () => {
    let clock = 1_000;
    const s = createSignalSource({ now: () => clock });
    const sub = join(repo, 'src');
    expect(await s.folderRoot(sub)).toBe(repo);
    rmSync(join(repo, '.git'), { recursive: true });
    clock += 30_000;
    expect(await s.folderRoot(sub)).toBe(repo);
    clock += 31_000;
    expect(await s.folderRoot(sub)).toBe(sub); // cache expired: not a repo any more, falls back to cwd
  });
  it('session_titles_use_the_last_ai_title_of_known_sessions_only', async () => {
    const claudeDir = join(dir, 'claude');
    mkdirSync(join(claudeDir, '-work-proj'), { recursive: true });
    const lines = [
      '{"type":"ai-title","aiTitle":"First title","sessionId":"s1"}',
      '{"type":"user","message":"hi"}',
      '{"type":"ai-title","aiTitle":"Final title","sessionId":"s1"}',
    ];
    writeFileSync(join(claudeDir, '-work-proj', 's1.jsonl'), lines.join('\n'));
    writeFileSync(join(claudeDir, '-work-proj', 's2.jsonl'), '{"type":"ai-title","aiTitle":"Other"}');
    const titles = await createSignalSource({ claudeDir }).sessionTitles(['s1']);
    expect([...titles]).toEqual([['s1', 'Final title']]);
  });
  it('session_titles_respect_the_same_claude_home_as_usage', async () => {
    const previous = process.env.SWITCHYARD_CLAUDE_HOME;
    const home = join(dir, 'custom-claude');
    const project = join(home, 'projects', '-work-project');
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'isolated-session.jsonl'), '{"type":"ai-title","aiTitle":"Isolated project"}\n');
    try {
      process.env.SWITCHYARD_CLAUDE_HOME = home;
      const titles = await createSignalSource().sessionTitles(['isolated-session']);
      expect(titles.get('isolated-session')).toBe('Isolated project');
    } finally {
      if (previous === undefined) delete process.env.SWITCHYARD_CLAUDE_HOME;
      else process.env.SWITCHYARD_CLAUDE_HOME = previous;
    }
  });

  it('session_titles_never_follow_a_session_id_out_of_the_project_folders', async () => {
    const claudeDir = join(dir, 'claude-escape');
    mkdirSync(join(claudeDir, '-work-proj'), { recursive: true });
    writeFileSync(join(claudeDir, 'outside.jsonl'), '{"type":"ai-title","aiTitle":"Outside"}\n');
    const titles = await createSignalSource({ claudeDir }).sessionTitles(['../outside']);
    expect([...titles]).toEqual([]);
  });
});

describe('findGitRoot', () => {
  it('a_subfolder_resolves_to_the_nearest_folder_with_a_git_entry', async () => {
    const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { findGitRoot } = await import('../../src/contexts/signals.ts');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'sy-root-')));
    mkdirSync(join(base, 'repo', '.git'), { recursive: true });
    mkdirSync(join(base, 'repo', 'macos', 'Sources'), { recursive: true });
    mkdirSync(join(base, 'wt', 'src'), { recursive: true });
    writeFileSync(join(base, 'wt', '.git'), 'gitdir: elsewhere');
    expect(findGitRoot(join(base, 'repo', 'macos', 'Sources'))).toBe(join(base, 'repo'));
    expect(findGitRoot(join(base, 'wt', 'src'))).toBe(join(base, 'wt'));
    expect(findGitRoot(join(base, 'none'))).toBe(join(base, 'none'));
  });
  it('a_claude_agent_worktree_belongs_to_the_repository_that_holds_it', async () => {
    const { findGitRoot } = await import('../../src/contexts/signals.ts');
    const { writeFileSync } = await import('node:fs');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'sy-wt-')));
    mkdirSync(join(base, 'repo', '.git'), { recursive: true });
    const wt = join(base, 'repo', '.claude', 'worktrees', 'agent-a1b2');
    mkdirSync(join(wt, 'src'), { recursive: true });
    writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/agent-a1b2');
    expect(findGitRoot(join(wt, 'src'))).toBe(join(base, 'repo'));
    expect(findGitRoot(wt)).toBe(join(base, 'repo'));
  });
  it('a_folder_reached_through_a_symlink_resolves_to_the_real_repository', async () => {
    const { findGitRoot } = await import('../../src/contexts/signals.ts');
    const { symlinkSync } = await import('node:fs');
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'sy-link-')));
    mkdirSync(join(base, 'renamed', '.git'), { recursive: true });
    mkdirSync(join(base, 'renamed', 'src'), { recursive: true });
    symlinkSync('renamed', join(base, 'old-name'));
    expect(findGitRoot(join(base, 'old-name', 'src'))).toBe(join(base, 'renamed'));
    expect(findGitRoot(join(base, 'old-name'))).toBe(join(base, 'renamed'));
  });
});
