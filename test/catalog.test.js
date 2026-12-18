import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { SonicPiCatalog } from '../src/catalog.js';
import { loadConfig, normalizeBufferId } from '../src/config.js';

test('normalizeBufferId handles numeric indices, numeric strings, and workspace names', () => {
  assert.deepEqual(normalizeBufferId(0), { index: 0, id: 'workspace_zero' });
  assert.deepEqual(normalizeBufferId('9'), { index: 9, id: 'workspace_nine' });
  assert.deepEqual(normalizeBufferId('workspace_three'), { index: 3, id: 'workspace_three' });
  assert.deepEqual(normalizeBufferId('workspace_two.spi'), { index: 2, id: 'workspace_two' });
  assert.throws(() => normalizeBufferId(10));
  assert.throws(() => normalizeBufferId('invalid'));
});

test('SonicPiCatalog parses local Sonic Pi v4.6 synths, fx, samples, scales, and chords', () => {
  const config = loadConfig(process.env);
  const catalog = new SonicPiCatalog(config);

  if (!config.sonicPiRoot || !fs.existsSync(config.sonicPiRoot)) {
    // Allow running in environments without Sonic Pi installed
    assert.ok(Array.isArray(catalog.getSynths()));
    return;
  }

  const synths = catalog.getSynths();
  const fx = catalog.getFx();
  const samples = catalog.getSamples();
  const scales = catalog.getScales();
  const chords = catalog.getChords();

  assert.ok(synths.length >= 40, `Expected >=40 synths, got ${synths.length}`);
  assert.ok(synths.some((s) => s.key === 'prophet'));
  assert.ok(synths.some((s) => s.key === 'tb303'));
  assert.ok(synths.some((s) => s.key === 'piano'));
  assert.ok(synths.some((s) => s.key === 'kalimba'));

  assert.ok(fx.length >= 30, `Expected >=30 fx, got ${fx.length}`);
  assert.ok(fx.some((f) => f.key === 'reverb'));
  assert.ok(fx.some((f) => f.key === 'echo'));
  assert.ok(fx.some((f) => f.key === 'ping_pong'));

  assert.ok(samples.total >= 150, `Expected >=150 samples, got ${samples.total}`);
  assert.ok(samples.all.includes('bd_haus'));
  assert.ok(samples.all.includes('loop_amen'));

  assert.ok(scales.length >= 40, `Expected >=40 scales, got ${scales.length}`);
  assert.ok(scales.some((sc) => sc.name === 'minor_pentatonic'));

  assert.ok(chords.length >= 50, `Expected >=50 chords, got ${chords.length}`);
  assert.ok(chords.some((c) => c.name === 'major7'));

  // Verify search filtering with includeOpts
  const searchRes = catalog.search({ category: 'synths', query: 'tb303', includeOpts: true });
  assert.equal(searchRes.synths.items.length, 1);
  assert.equal(searchRes.synths.items[0].key, 'tb303');
  assert.ok(Object.keys(searchRes.synths.items[0].opts).length > 5);

  // Verify workspace buffers listing (always 10 buffers)
  const buffers = catalog.listBuffers();
  assert.equal(buffers.length, 10);
  assert.equal(buffers[0].id, 'workspace_zero');
  assert.equal(buffers[9].id, 'workspace_nine');
});
