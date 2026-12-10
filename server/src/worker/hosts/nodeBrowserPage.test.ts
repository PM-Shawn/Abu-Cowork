import { describe, expect, it } from 'vitest';
import { createNodeBrowserFrameObservations } from './nodeBrowserPage';

describe('native browser observation lifetime', () => {
  it('keeps one stable observation until a real document event changes it', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const revision = observations.begin(session);
    const first = observations.observe(session, revision, 'main', 'loader');
    expect(observations.observe(session, revision, 'main', 'loader')).toBe(first);
    observations.navigate(session, 'main', 'next-loader');
    expect(observations.current(session, 'main')).toBeUndefined();
    expect(() => observations.observe(session, revision, 'main', 'loader')).toThrow('changed during observation');
    const next = observations.observe(session, observations.begin(session), 'main', 'next-loader');
    expect(next).not.toBe(first);
    expect(observations.current(session, 'main')).toMatchObject({ generation: next, loaderId: 'next-loader' });
  });

  it.each(['remove', 'swap'])('prevents a stale %s tree from restoring a detached frame', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const original = observations.begin(session);
    observations.observe(session, original, 'child', 'loader', 'parent');
    observations.detach(session, 'child');
    expect(observations.current(session, 'child')).toBeUndefined();
    expect(() => observations.observe(session, original, 'child', 'loader', 'parent')).toThrow();
    expect(() => observations.observe(session, observations.begin(session), 'child', 'loader', 'parent')).toThrow();
    observations.attach(session, 'child', 'parent');
    const restored = observations.observe(session, observations.begin(session), 'child', 'new-loader', 'parent');
    expect(observations.current(session, 'child')?.generation).toBe(restored);
  });

  it('invalidates observed descendants in other sessions when their ancestor detaches', () => {
    const observations = createNodeBrowserFrameObservations();
    const root = {};
    const remote = {};
    observations.register(root); observations.register(remote);
    observations.observe(root, observations.begin(root), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    observations.observe(remote, observations.begin(remote), 'nested', 'nested-loader', 'child');
    const pending = observations.begin(remote);
    observations.detach(root, 'main');
    expect(observations.current(remote, 'child')).toBeUndefined();
    expect(observations.current(remote, 'nested')).toBeUndefined();
    expect(() => observations.observe(remote, pending, 'child', 'child-loader', 'main')).toThrow();
    expect(() => observations.observe(remote, observations.begin(remote), 'nested', 'nested-loader', 'child')).toThrow();
  });

  it('requires a new observation after session replacement and never reuses old generations', () => {
    const observations = createNodeBrowserFrameObservations();
    const original = {};
    observations.register(original);
    const generation = observations.observe(original, observations.begin(original), 'main', 'loader');
    observations.close(original);
    expect(() => observations.current(original, 'main')).toThrow('session closed');
    const replacement = {};
    observations.register(replacement);
    expect(observations.current(replacement, 'main')).toBeUndefined();
    expect(observations.observe(replacement, observations.begin(replacement), 'main', 'loader')).not.toBe(generation);
  });

  it('refuses an old response after a new frame event while its query was pending', () => {
    const observations = createNodeBrowserFrameObservations();
    const session = {};
    observations.register(session);
    const pending = observations.begin(session);
    observations.attach(session, 'child', 'main');
    expect(() => observations.observe(session, pending, 'main', 'old-loader')).toThrow();
  });

  it('binds a forwarded dialog to its original Page and remote document', () => {
    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page); observations.register(remote);
    observations.observe(page, observations.begin(page), 'main', 'main-loader');
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
    const relation = observations.relation(page, remote, 'child');
    expect(relation.frameSession).toBe(remote);
    expect(relation.chain.map(member => member.frameId)).toEqual(['child', 'main']);
    expect(() => observations.verifyRelation(relation, page)).not.toThrow();
    expect(() => observations.verifyRelation(relation, remote)).toThrow('another event channel');
    expect(() => observations.verifyRelation(relation, {})).toThrow('another event channel');
  });

  it.each(['navigate-parent', 'detach-parent', 'navigate-frame', 'close-frame', 'close-page'])(
    'invalidates the original dialog relationship after %s', action => {
      const observations = createNodeBrowserFrameObservations();
      const page = {};
      const remote = {};
      observations.register(page); observations.register(remote);
      observations.observe(page, observations.begin(page), 'main', 'main-loader');
      observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'main');
      const relation = observations.relation(page, remote, 'child');
      if (action === 'navigate-parent') observations.navigate(page, 'main', 'next-loader');
      if (action === 'detach-parent') observations.detach(page, 'main');
      if (action === 'navigate-frame') observations.navigate(remote, 'child', 'next-loader', 'main');
      if (action === 'close-frame') observations.close(remote);
      if (action === 'close-page') observations.close(page);
      expect(() => observations.verifyRelation(relation, page)).toThrow();
    });

  it('refuses a frame without its confirmed parent and a frame from another Page', () => {
    const observations = createNodeBrowserFrameObservations();
    const page = {};
    const remote = {};
    observations.register(page); observations.register(remote);
    observations.observe(remote, observations.begin(remote), 'child', 'child-loader', 'missing');
    expect(() => observations.relation(page, remote, 'child')).toThrow('ambiguous');
    observations.observe(remote, observations.begin(remote), 'other-main', 'other-loader');
    expect(() => observations.relation(page, remote, 'other-main')).toThrow('another Page');
  });
});
