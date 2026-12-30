import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NotesMemory } from './.build/memory.mjs';

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'eva-notes-'));
  writeFileSync(
    join(dir, 'aurora.md'),
    '# Aurora\n\nThe Aurora launch date is March 15. The dashboard is for indie creators.\n\n## Database\n\nThe database migration deadline is Friday and must not slip.\n',
  );
  writeFileSync(
    join(dir, 'prefs.md'),
    '# Preferences\n\nBe concise. Use bullet points for lists. Never commit without asking.\n',
  );
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'sub', 'standup.md'), '# Standup\n\nStandup is at 9:30 every weekday.\n');
  return dir;
}

test('indexes markdown files recursively', () => {
  const mem = new NotesMemory();
  const status = mem.load(fixture());
  assert.equal(status.ready, true);
  assert.equal(status.files, 3);
  assert.ok(status.chunks >= 3);
});

test('retrieves the most relevant chunk', () => {
  const mem = new NotesMemory();
  mem.load(fixture());
  const hits = mem.search('when is the Aurora launch date?', 3);
  assert.ok(hits.length > 0);
  assert.match(hits[0].text, /March 15/);
});

test('title matches rank higher', () => {
  const mem = new NotesMemory();
  mem.load(fixture());
  const hits = mem.search('standup time', 3);
  assert.ok(hits.length > 0);
  assert.equal(hits[0].title, 'Standup');
});

test('returns empty for unrelated queries', () => {
  const mem = new NotesMemory();
  mem.load(fixture());
  const hits = mem.search('quantum chromodynamics', 3);
  assert.equal(hits.length, 0);
});

test('reports an error for a missing folder', () => {
  const mem = new NotesMemory();
  const status = mem.load('/definitely/not/a/real/path');
  assert.equal(status.ready, false);
  assert.ok(status.error);
});

test('semantic search blends embedding similarity', async () => {
  const mem = new NotesMemory();
  mem.load(fixture());
  // Fake embedder: maps texts to 2-D vectors by topic keyword.
  const embed = async (texts) =>
    texts.map((t) => {
      const s = t.toLowerCase();
      return [s.includes('launch') || s.includes('release') ? 1 : 0, s.includes('standup') ? 1 : 0];
    });
  mem.setEmbedder(embed);
  await mem.indexEmbeddings();
  await mem.prepareQuery('when is the release?');
  const hits = mem.search('when is the release?', 3);
  assert.ok(hits.length > 0);
  assert.match(hits[0].text, /March 15/);
  mem.close();
});

test('remember() appends to eva-memory.md and reindexes', () => {
  const dir = fixture();
  const mem = new NotesMemory();
  mem.load(dir);
  const file = mem.remember('The staging server is called borealis.');
  assert.match(file, /eva-memory\.md$/);
  const hits = mem.search('staging server borealis', 3);
  assert.ok(hits.length > 0);
  assert.match(hits[0].text, /borealis/);
  mem.close();
});

test('formatContext includes path and title', () => {
  const mem = new NotesMemory();
  mem.load(fixture());
  const hits = mem.search('database migration', 2);
  const ctx = mem.formatContext(hits);
  assert.match(ctx, /Note: aurora\.md/);
  assert.match(ctx, /migration/);
});
