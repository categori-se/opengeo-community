import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {lstat, mkdir, readFile, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
export const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');

export function csv(rows, columns) {
  const cell = value => {
    if (value === null || value === undefined) return '';
    const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
  };
  return Buffer.from([columns, ...rows.map(row => columns.map(key => row[key]))].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n');
}

// Preflight every destination. Do not replace a learner's modified export.
export async function writeOutputs(output, files) {
  const reused = new Set();
  for (const [name, bytes] of files) {
    const path = join(output, name);
    let info;
    try {info = await lstat(path);} catch (error) {if (error.code === 'ENOENT') continue; throw error;}
    assert.ok(info.isFile() && !info.isSymbolicLink(), `Expected a regular output file: ${name}`);
    assert.ok(Buffer.from(bytes).equals(await readFile(path)), `${name} differs; choose a new output directory.`);
    reused.add(name);
  }
  for (const [name, bytes] of files) if (!reused.has(name)) {
    const path = join(output, name);
    await mkdir(dirname(path), {recursive: true});
    await writeFile(path, bytes, {flag: 'wx'});
  }
  return [...files].map(([name, bytes]) => ({name, bytes: bytes.length, sha256: sha256(bytes), reused: reused.has(name)}));
}

export function options(argv, required) {
  const result = {};
  for (let i = 0; i < argv.length; i += 2) {
    assert.ok(required.includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('--'), `Use ${required.map(key => key + ' PATH').join(' ')}`);
    assert.ok(!result[argv[i]], `Repeated option ${argv[i]}`);
    result[argv[i]] = argv[i + 1];
  }
  for (const key of required) assert.ok(result[key], `Missing ${key}`);
  return result;
}
