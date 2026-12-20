import { describe, it, expect, beforeEach } from 'vitest';
import { usePermissionStore } from '../permission-store';

// `search_knowledge` only reads, and so do the tools that are auto-allowed.
// The difference is where the result goes: claims and quotes from the user's
// documents are sent to the chat's AI provider. So it must take the ordinary
// permission card (once / for the session / always) and never skip it.
describe('permission-store: search_knowledge is never auto-allowed', () => {
  beforeEach(() => {
    usePermissionStore.setState({
      toolCallSession: new Set<string>(),
      toolCallAlways: [],
    });
  });

  it('is not on the auto-allow list', () => {
    expect(usePermissionStore.getState().isToolAutoAllowed('search_knowledge')).toBe(false);
  });

  it('needs asking until the user has answered', () => {
    const store = usePermissionStore.getState();

    expect(store.isToolAllowed('search_knowledge', null, null)).toBe('none');
    expect(store.isToolAllowed('search_knowledge', 'conn-1', '/projects/a')).toBe('none');
  });

  it('is not covered by an approval of another reading tool', () => {
    usePermissionStore.getState().allowToolSession('web_search');
    usePermissionStore.getState().allowToolAlways('read_file', null, null);

    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', null, null)).toBe('none');
  });

  it('is allowed for the session once the user says so, and no longer after a restart', () => {
    usePermissionStore.getState().allowToolSession('search_knowledge');
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', null, null)).toBe('session');

    // A new session starts with an empty set: the grant was not persisted.
    usePermissionStore.setState({ toolCallSession: new Set<string>() });
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', null, null)).toBe('none');
  });

  it('is allowed always once the user says so, and can be taken back', () => {
    usePermissionStore.getState().allowToolAlways('search_knowledge', null, null);
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', null, null)).toBe('always');
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', 'conn-1', '/projects/a')).toBe('always');

    usePermissionStore.getState().removeToolAlways('search_knowledge', null, null);
    expect(usePermissionStore.getState().isToolAllowed('search_knowledge', null, null)).toBe('none');
  });
});
