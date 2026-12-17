import assert from 'node:assert/strict';
import {it} from 'node:test';
import {JSDOM} from 'jsdom';
import {retainedViewActivity} from '../src/lib/retainedViewActivity.js';

it('keeps facet and document visibility independent and releases activity once', () => {
  const dom = new JSDOM('<section><input value="unsaved"></section>');
  const document = dom.window.document, surface = document.querySelector('section');
  let visibility = 'visible', suspends = 0, resumes = 0;
  Object.defineProperty(document, 'visibilityState', {get: () => visibility});
  const activity = retainedViewActivity(surface, {suspend: () => suspends++, resume: () => resumes++});
  const hideTab = value => {visibility = value; document.dispatchEvent(new dom.window.Event('visibilitychange'));};
  assert.equal(activity.active, true);
  activity.suspend(); activity.suspend();
  assert.equal(suspends, 1);
  hideTab('hidden'); activity.resume();
  assert.equal(activity.active, false, 'A visible facet in a hidden tab stays suspended');
  assert.equal(resumes, 0);
  hideTab('visible');
  assert.equal(activity.active, true); assert.equal(resumes, 1);
  hideTab('hidden'); activity.suspend(); hideTab('visible');
  assert.equal(activity.active, false, 'A foreground tab must not resume a hidden facet');
  activity.resume();
  assert.equal(resumes, 2);
  assert.equal(surface.querySelector('input').value, 'unsaved');
  activity.dispose(); activity.dispose();
  hideTab('hidden'); hideTab('visible'); activity.resume();
  assert.equal(activity.active, false); assert.equal(resumes, 2); assert.equal(suspends, 3);
  dom.window.close();
});

it('does not resume an initially hidden document until it becomes visible', () => {
  const dom = new JSDOM('<section></section>');
  const document = dom.window.document;
  let visibility = 'hidden', resumes = 0;
  Object.defineProperty(document, 'visibilityState', {get: () => visibility});
  const activity = retainedViewActivity(document.querySelector('section'), {suspend() {}, resume() {resumes++;}});
  assert.equal(activity.active, false);
  activity.resume(); assert.equal(resumes, 0);
  visibility = 'visible'; document.dispatchEvent(new dom.window.Event('visibilitychange'));
  assert.equal(resumes, 1);
  activity.dispose(); dom.window.close();
});
