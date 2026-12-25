import { useState, type ComponentPropsWithoutRef, type MouseEvent } from 'react';
import { ImageOff } from 'lucide-react';
import { t } from '@/lib/i18n';
import { remoteImageHost } from '@/lib/remote-image-guard';

type GuardedImageProps = ComponentPropsWithoutRef<'img'>;

/**
 * An `<img>` for text the user did not write: model and agent output.
 *
 * Showing such text must not make a network request (see
 * `lib/remote-image-guard.ts`). So a remote image is not rendered until the
 * user asks for it. In its place: the alt text, the host the request would go
 * to, and a control to load it. Images that are already local render as before.
 */
export function GuardedImage({ src, alt, ...props }: GuardedImageProps) {
  // The address the user agreed to, not a flag: a streaming reply re-renders
  // this same element with a longer URL, and consent for the address that was
  // on screen must not carry over to another one.
  const [allowedSrc, setAllowedSrc] = useState<string | null>(null);

  const host = src ? remoteImageHost(src) : null;
  if (!src || host === null || allowedSrc === src) {
    return <img {...props} src={src} alt={alt} />;
  }

  const handleLoad = (e: MouseEvent<HTMLButtonElement>) => {
    // The image may sit inside a link: loading it is not following the link.
    e.preventDefault();
    e.stopPropagation();
    setAllowedSrc(src);
  };

  return (
    <span
      className="inline-flex max-w-full items-center gap-1.5 rounded border border-border px-1.5 py-0.5 align-middle text-xs text-muted-foreground"
      title={t('chat.remoteImageNotLoaded', { host })}
      data-remote-image-blocked=""
    >
      <ImageOff className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
      <span className="truncate text-foreground">{alt || t('chat.remoteImage')}</span>
      <span className="truncate">{host}</span>
      <button
        type="button"
        onClick={handleLoad}
        className="shrink-0 rounded border border-border px-1.5 py-0.5 font-medium text-foreground outline-none transition-colors duration-150 hover:bg-muted focus:ring-1 focus:ring-ring"
      >
        {t('chat.loadRemoteImage')}
      </button>
    </span>
  );
}
