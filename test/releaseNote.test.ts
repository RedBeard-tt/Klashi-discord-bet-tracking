import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ANNOUNCED_COMMIT_SHA_KEY, announceFeatureDeploy, parseReleaseNote } from '../src/releaseNote.js';

describe('parseReleaseNote', () => {
  it('announces feat, scoped feat, and breaking feat, and drops the prefix', () => {
    expect(parseReleaseNote('feat: show each parlay leg', 'Parlays now list every pick on its own line.')).toEqual({
      announce: true,
      title: 'show each parlay leg',
      body: 'Parlays now list every pick on its own line.',
    });
    expect(parseReleaseNote('feat(bets): show each parlay leg', '')).toEqual({
      announce: true,
      title: 'show each parlay leg',
      body: '',
    });
    expect(parseReleaseNote('feat!: show each parlay leg', 'Ships a breaking change.')).toEqual({
      announce: true,
      title: 'show each parlay leg',
      body: 'Ships a breaking change.',
    });
    expect(parseReleaseNote('feat(bets)!: show each parlay leg', 'body')).toMatchObject({
      announce: true,
      title: 'show each parlay leg',
    });
  });

  it('does not announce fix, docs, chore, refactor, test, or a plain subject', () => {
    for (const subject of [
      'fix: quiet restart',
      'docs: readme',
      'chore: bump deps',
      'refactor: rename',
      'test: cover parser',
      'show each parlay leg',
      'Feat: uppercase does not count',
    ]) {
      expect(parseReleaseNote(subject, 'This body is ignored.')).toEqual({ announce: false });
    }
  });

  it('keeps the body separate from the title', () => {
    expect(parseReleaseNote('feat: title line', 'first paragraph\n\nsecond')).toEqual({
      announce: true,
      title: 'title line',
      body: 'first paragraph\n\nsecond',
    });
  });
});

function memoryDeploy(initial?: { sha: string; subject: string; body: string }) {
  const meta = new Map<string, string>();
  const posts: { title?: string; description?: string }[] = [];
  let note = initial ?? { sha: '', subject: '', body: '' };
  let env: NodeJS.ProcessEnv = {};
  let postId: string | null = 'msg-1';
  let readFile: (path: string) => string = () => JSON.stringify(note);

  const run = () =>
    announceFeatureDeploy({
      releaseNotePath: 'release-note.json',
      env,
      readFile,
      getMeta: (key) => meta.get(key),
      setMeta: (key, value) => {
        meta.set(key, value);
      },
      post: async (message) => {
        const embed = message.embeds?.[0];
        posts.push({ title: embed?.title, description: embed?.description });
        return postId;
      },
    });

  return {
    meta,
    posts,
    run,
    setNote(next: { sha: string; subject: string; body: string }) {
      note = next;
    },
    setEnv(next: NodeJS.ProcessEnv) {
      env = next;
    },
    setPostId(id: string | null) {
      postId = id;
    },
    setReadFile(fn: (path: string) => string) {
      readFile = fn;
    },
  };
}

describe('announceFeatureDeploy', () => {
  it('posts a first feat sha and then stores it', async () => {
    const meta = new Map<string, string>();
    const order: string[] = [];
    let title: string | undefined;
    await announceFeatureDeploy({
      releaseNotePath: 'release-note.json',
      env: {},
      readFile: () =>
        JSON.stringify({
          sha: 'aaa',
          subject: 'feat: show each parlay leg',
          body: 'Parlays now list every pick on its own line.',
        }),
      getMeta: (key) => meta.get(key),
      setMeta: (key, value) => {
        order.push('set');
        meta.set(key, value);
      },
      post: async (message) => {
        order.push('post');
        title = message.embeds?.[0]?.title;
        expect(meta.has(ANNOUNCED_COMMIT_SHA_KEY)).toBe(false);
        return 'msg-1';
      },
    });
    expect(order).toEqual(['post', 'set']);
    expect(title).toBe('🎉 show each parlay leg');
    expect(meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('aaa');
  });

  it('stores a first non-feat sha and does not post', async () => {
    const deploy = memoryDeploy({ sha: 'bbb', subject: 'fix: quiet restart', body: 'No channel post.' });
    await deploy.run();
    expect(deploy.posts).toHaveLength(0);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('bbb');
  });

  it('does not post the same sha again', async () => {
    const deploy = memoryDeploy({ sha: 'aaa', subject: 'feat: show each parlay leg', body: 'Once.' });
    await deploy.run();
    await deploy.run();
    expect(deploy.posts).toHaveLength(1);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('aaa');
  });

  it('stores a new fix sha and does not post', async () => {
    const deploy = memoryDeploy({ sha: 'aaa', subject: 'feat: first', body: 'Posted.' });
    await deploy.run();
    deploy.setNote({ sha: 'ccc', subject: 'fix: follow-up', body: 'Silent.' });
    await deploy.run();
    expect(deploy.posts).toHaveLength(1);
    expect(deploy.posts[0]!.title).toBe('🎉 first');
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('ccc');
  });

  it('posts a new feat sha and then stores it', async () => {
    const deploy = memoryDeploy({ sha: 'aaa', subject: 'fix: earlier', body: '' });
    await deploy.run();
    deploy.setNote({
      sha: 'ddd',
      subject: 'feat(bets): show each parlay leg',
      body: 'Parlays now list every pick on its own line.',
    });
    await deploy.run();
    expect(deploy.posts).toHaveLength(1);
    expect(deploy.posts[0]).toEqual({
      title: '🎉 show each parlay leg',
      description: 'Parlays now list every pick on its own line.',
    });
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('ddd');
  });

  it('leaves the old sha in place when the post returns null', async () => {
    const deploy = memoryDeploy({ sha: 'aaa', subject: 'fix: stored', body: '' });
    await deploy.run();
    deploy.setNote({ sha: 'eee', subject: 'feat: next feature', body: 'Should retry.' });
    deploy.setPostId(null);
    await deploy.run();
    expect(deploy.posts).toHaveLength(1);
    expect(deploy.posts[0]!.title).toBe('🎉 next feature');
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('aaa');
  });

  it('leaves meta unchanged and posts nothing when the note is missing', async () => {
    const deploy = memoryDeploy();
    deploy.meta.set(ANNOUNCED_COMMIT_SHA_KEY, 'already');
    deploy.setReadFile(() => {
      throw new Error('ENOENT');
    });
    await deploy.run();
    expect(deploy.posts).toHaveLength(0);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('already');
  });

  it('posts nothing and writes nothing when the sha is empty', async () => {
    const deploy = memoryDeploy({ sha: '', subject: 'feat: local dev', body: 'Should not post.' });
    await deploy.run();
    expect(deploy.posts).toHaveLength(0);
    expect(deploy.meta.size).toBe(0);
  });

  it('posts nothing when the railway sha has no message and the file is for a different commit', async () => {
    const deploy = memoryDeploy({ sha: 'file-sha', subject: 'feat: wrong commit', body: 'Stale file.' });
    deploy.meta.set(ANNOUNCED_COMMIT_SHA_KEY, 'previous');
    deploy.setEnv({ RAILWAY_GIT_COMMIT_SHA: 'railway-sha' });
    await deploy.run();
    expect(deploy.posts).toHaveLength(0);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('previous');
  });

  it('posts a GitHub push deploy from RAILWAY_GIT_COMMIT_MESSAGE when the file sha is empty', async () => {
    const deploy = memoryDeploy({ sha: '', subject: '', body: '' });
    deploy.setEnv({
      RAILWAY_GIT_COMMIT_SHA: 'pushed-sha',
      RAILWAY_GIT_COMMIT_MESSAGE: 'feat: the channel just got louder',
    });
    await deploy.run();
    expect(deploy.posts).toEqual([{ title: '🎉 the channel just got louder', description: undefined }]);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('pushed-sha');
  });

  it('stores a pushed fix and does not post, ignoring a stale feat file', async () => {
    const deploy = memoryDeploy({ sha: 'old-file', subject: 'feat: stale', body: 'Not this deploy.' });
    deploy.setEnv({
      RAILWAY_GIT_COMMIT_SHA: 'pushed-sha',
      RAILWAY_GIT_COMMIT_MESSAGE: 'fix: quiet restart',
    });
    await deploy.run();
    expect(deploy.posts).toHaveLength(0);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('pushed-sha');
  });

  it('uses the file body when the railway sha matches, ignoring the message env var', async () => {
    const deploy = memoryDeploy({
      sha: 'abc',
      subject: 'feat: from the file',
      body: 'body from the file',
    });
    deploy.setEnv({
      RAILWAY_GIT_COMMIT_SHA: 'abc',
      RAILWAY_GIT_COMMIT_MESSAGE: 'fix: this is not the announcement',
    });
    await deploy.run();
    expect(deploy.posts).toEqual([{ title: '🎉 from the file', description: 'body from the file' }]);
    expect(deploy.meta.get(ANNOUNCED_COMMIT_SHA_KEY)).toBe('abc');
  });
});

describe('write-release-note', () => {
  it('writes sha, subject, and body from git HEAD', () => {
    const dir = mkdtempSync(join(tmpdir(), 'release-note-'));
    const out = join(dir, 'release-note.json');
    execFileSync(process.execPath, ['scripts/write-release-note.mjs', out], { encoding: 'utf8' });
    const note = JSON.parse(readFileSync(out, 'utf8')) as { sha: string; subject: string; body: string };
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const subject = execFileSync('git', ['log', '-1', '--format=%s'], { encoding: 'utf8' }).trim();
    expect(note.sha).toBe(sha);
    expect(note.subject).toBe(subject);
    expect(typeof note.body).toBe('string');
  });
});
