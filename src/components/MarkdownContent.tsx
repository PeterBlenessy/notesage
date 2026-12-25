import { memo } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';
import { useEditorStore } from '@/stores/editor-store';
import { useWorkspaceStore } from '@/stores/workspace-store';
import { handleLinkNavigation } from '@/lib/link-utils';
import { GuardedImage } from '@/components/GuardedImage';

interface MarkdownContentProps {
  content: string;
  className?: string;
  /**
   * What to do with an image that is not on this machine. The default,
   * `'ask'`, is for model and agent output: nothing is fetched until the user
   * asks (see `GuardedImage`). `'load'` is ONLY for a document of the user's
   * own that is being previewed, which shows its images as the editor does.
   * Never pass it for anything a model wrote.
   */
  remoteImages?: 'ask' | 'load';
}

// Resolve workspace roots + openTab at click time via getState() rather than
// subscribing. Link clicks are rare, and subscribing forced every rendered chat
// message to re-render — and ReactMarkdown to re-parse its whole body — whenever
// the project or explorer-folder lists changed. Reading on demand keeps this
// component's render a pure function of its props.
async function handleLinkClick(e: React.MouseEvent<HTMLAnchorElement>, href: string) {
  e.preventDefault();
  const { projects, explorerFolders } = useWorkspaceStore.getState();
  const { openTab } = useEditorStore.getState();
  const roots = [
    ...projects.map((p) => p.path),
    ...explorerFolders.map((f) => f.path),
  ];
  await handleLinkNavigation(href, openTab, roots);
}

// Hoisted to module scope: both the plugin array and the components map were
// previously allocated per render, defeating ReactMarkdown's own memoization
// and churning garbage in the chat list. The `a` handler reads stores via
// getState() at click time (see handleLinkClick above), so it closes over
// nothing render-scoped — safe to share a single instance across all renders.
const REMARK_PLUGINS = [remarkGfm];

const DOCUMENT_COMPONENTS: Components = {
  a: ({ href, children, ...props }) => (
    <a
      {...props}
      href={href}
      onClick={(e) => href && handleLinkClick(e, href)}
      className="underline decoration-muted-foreground/40 underline-offset-2 hover:decoration-foreground transition-colors cursor-pointer"
    >
      {children}
    </a>
  ),
};

const MARKDOWN_COMPONENTS: Components = {
  ...DOCUMENT_COMPONENTS,
  // What this component renders is mostly model and agent output, and showing
  // it must not make a network request: react-markdown's default `<img>`
  // fetched a remote image as soon as the message appeared. `GuardedImage`
  // holds a remote image back until the user asks for it. `node` is
  // react-markdown's own prop and is not passed on.
  img: ({ node, ...props }) => <GuardedImage {...props} />,
};

function MarkdownContentImpl({ content, className, remoteImages = 'ask' }: MarkdownContentProps) {
  return (
    <div
      className={cn(
        'chat-markdown leading-relaxed overflow-hidden [&>*:first-child]:mt-0 [&>*:last-child]:mb-0',
        className,
      )}
    >
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        components={remoteImages === 'load' ? DOCUMENT_COMPONENTS : MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}

// Memoized on its props (content, className, remoteImages): markdown parsing
// via ReactMarkdown is the hot cost in the chat list. Without this, every chat-store change (e.g. the
// isLoading toggle at the start/end of a send, or a single message streaming)
// re-rendered ALL rendered messages and re-parsed each one's full markdown.
// Now an instance only re-parses when its own `content` actually changes — the
// streaming message updates, the rest stay cached (audit perf B1).
export const MarkdownContent = memo(MarkdownContentImpl);
