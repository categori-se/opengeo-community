import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp, readFile, writeFile, access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import Polygon from '../../app/node_modules/ol/geom/Polygon.js';
import MultiPolygon from '../../app/node_modules/ol/geom/MultiPolygon.js';
import {covering, withinRadius, polygonDistance, nearestByDesignation, projectPosition} from './spatial.mjs';
import {validPercentile, summarizePercentiles, decisionsFor, continuityEnergy} from './decisions.js';
import {indicatorDictionary, dictionaryMarkdown} from './dictionary.mjs';
import {writeOutputs} from './io.mjs';
import {createMarkdownIt, parseMarkdown} from '../../app/node_modules/@observablehq/framework/dist/markdown.js';
import {transpileJavaScript} from '../../app/node_modules/@observablehq/framework/dist/javascript/transpile.js';
import {parse} from '../../app/node_modules/acorn/dist/acorn.mjs';

const ring = (x, y, side) => [[x, y], [x + side, y], [x + side, y + side], [x, y + side], [x, y]];
const record = (geometry, properties = {}) => ({geometry, extent: geometry.getExtent(), feature: {properties}});

test('metric projection has the declared Massachusetts Mainland false origin', () => {
  const point = projectPosition([-71.5, 41]);
  assert.ok(Math.abs(point[0] - 200000) < 0.001 && Math.abs(point[1] - 750000) < 0.001);
  assert.throws(() => projectPosition([NaN, 42]));
});

test('filled polygon distance preserves holes and their boundary', () => {
  const donut = record(new Polygon([ring(0, 0, 10), ring(4, 4, 2).reverse()]));
  assert.equal(polygonDistance([2, 2], donut), 0);
  assert.equal(polygonDistance([5, 5], donut), 1);
  assert.equal(polygonDistance([4, 5], donut), 0);
  assert.equal(polygonDistance([13, 14], donut), 5);
});

test('shared-boundary point preserves both matches', () => {
  const polygons = [record(new Polygon([ring(0, 0, 10)]), {GEOID: 'A'}), record(new Polygon([ring(10, 0, 10)]), {GEOID: 'B'})];
  assert.deepEqual(covering([10, 5], polygons).map(r => r.feature.properties.GEOID), ['A', 'B']);
  assert.equal(covering([40, 5], polygons).length, 0);
});

test('circle selection uses distance to filled polygon, including corner tangency', () => {
  const polygon = record(new Polygon([ring(0, 0, 10)]));
  assert.equal(withinRadius([13, 14], [polygon], 5).length, 1);
  assert.equal(withinRadius([13, 14], [polygon], 4.9).length, 0);
  assert.throws(() => withinRadius([0, 0], [polygon], -1));
});

test('multipart designations use minimum distance across municipal records', () => {
  const props = {ACECID: 7, NAME: 'Invented designation', DES_DATE: '1/1/2000'};
  const polys = [record(new Polygon([ring(0, 0, 10)]), props),
    record(new MultiPolygon([[ring(30, 0, 10)], [ring(60, 0, 10)]]), props),
    record(new Polygon([ring(100, 0, 10)]), {...props, ACECID: 8})];
  const result = nearestByDesignation([50, 5], polys);
  assert.equal(result.length, 2); assert.equal(result[0].id, 7); assert.equal(result[0].distanceM, 10);
});

test('missing ranks never become zero and ranks are never locally recalculated', () => {
  assert.equal(validPercentile(0), 0); assert.equal(validPercentile(100), 100);
  for (const value of [null, undefined, '', '90', -9999, NaN, Infinity, 101]) assert.equal(validPercentile(value), null);
  const result = summarizePercentiles([{rank: 90}, {rank: 99}, {rank: null}], 'rank');
  assert.deepEqual(result, {total: 3, valid: 2, missing: 1, minimum: 90, median: 94.5, maximum: 99});
  assert.equal(summarizePercentiles([{rank: null}], 'rank').median, null);
});

test('flood percentile and mapped point exposure trigger independent follow-ups', () => {
  const ranked = decisionsFor({CLIMpctilFLD: 95, nfhl_sfha_match: null});
  assert.ok(ranked.some(r => r.decision === 'Climate investigation'));
  assert.ok(!ranked.some(r => r.decision === 'Flood verification'));
  const intersected = decisionsFor({CLIMpctilFLD: 0, nfhl_sfha_match: true});
  assert.ok(intersected.some(r => r.decision === 'Flood verification'));
  assert.ok(!intersected.some(r => r.decision === 'Climate investigation'));
});

test('criticality assumptions change tasks without changing real records', () => {
  const row = {nameplate_mw: 1, criticality_status: 'not established', SEpctileHHB: 90};
  const original = structuredClone(row);
  const actions = decisionsFor(row, {assumedEssentialService: true});
  assert.ok(actions.some(r => r.decision === 'Outreach and continuity planning'));
  assert.ok(actions.some(r => r.decision === 'Continuity scenario (hypothetical)'));
  assert.deepEqual(row, original);
  assert.equal(decisionsFor({})[0].decision, 'Evidence review');
});

test('continuity arithmetic distinguishes delivered energy and nominal capacity', () => {
  assert.equal(continuityEnergy({loadKW: 100, durationHours: 72}).deliveredMWh, 7.2);
  assert.equal(continuityEnergy({loadKW: 100, durationHours: 72, efficiency: 0.9, usableFraction: 0.8}).nominalStorageMWh, 10);
  assert.throws(() => continuityEnergy({loadKW: 100, durationHours: 72, efficiency: 0}));
});

test('dictionary covers all configured indicators and separates combined components', async () => {
  const configuration = JSON.parse(await readFile(new URL('../../app/src/data/massgis-enviroscreen.json', import.meta.url)));
  assert.equal(indicatorDictionary(configuration).length, 30);
  assert.equal(indicatorDictionary(configuration).find(r => r.field === 'CLIMpctilFLD').sourceField, 'PopFloodPct');
  const text = await readFile(new URL('./indicator-dictionary.md', import.meta.url), 'utf8');
  assert.equal(text, dictionaryMarkdown(configuration));
  assert.match(text, /weighted component scores/);
});

test('changed output stops the whole write before another file is created', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ma-exercise-test-'));
  await writeFile(join(directory, 'existing.txt'), 'learner edit');
  await assert.rejects(writeOutputs(directory, new Map([['new.txt', Buffer.from('new')], ['existing.txt', Buffer.from('original')]])), /differs/);
  await assert.rejects(access(join(directory, 'new.txt')));
  assert.equal(await readFile(join(directory, 'existing.txt'), 'utf8'), 'learner edit');
});

test('native Framework cells compile to valid JavaScript and method SQL stays illustrative', async () => {
  for (const name of ['index.md', 'README.md', 'methods.md', 'rights.md', 'studio.md', 'indicator-dictionary.md']) {
    const path = '/' + name.slice(0, -3);
    const page = parseMarkdown(await readFile(new URL('./' + name, import.meta.url), 'utf8'), {path, md: createMarkdownIt()});
    if (name !== 'index.md') assert.equal(page.code.length, 0, `${name}: prose and example code must not execute`);
    for (const cell of page.code) {
      const compiled = transpileJavaScript(cell.node, {path, id: cell.id, mode: cell.mode,
        resolveImport: value => value, resolveFile: value => value});
      assert.doesNotThrow(() => parse(compiled, {ecmaVersion: 'latest', sourceType: 'module'}), `${name}: invalid compiled cell ${cell.id}`);
    }
  }
});
