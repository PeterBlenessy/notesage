import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useHfAccount } from "@/hooks/useHfAccount";
import { t } from "@/lib/i18n";
import { useHfAccountStore } from "@/stores/hf-account-store";

/**
 * HuggingFaceAccount — the one place the user's Hugging Face account is
 * shown and changed (Settings → Local AI, above the models).
 *
 * Three states, one line each: signed out, waiting for the browser, signed
 * in — plus "sign in again" when Hugging Face has stopped accepting the
 * stored sign-in. Signing in is never required: public models download
 * without it.
 *
 * Nothing is shown in a build that cannot sign in (no OAuth client ID): a
 * card whose only content is "not available" is noise in front of the models.
 */
export function HuggingFaceAccount() {
  useHfAccount();
  const status = useHfAccountStore((s) => s.status);
  const loaded = useHfAccountStore((s) => s.loaded);
  const signingIn = useHfAccountStore((s) => s.signingIn);

  if (!loaded || !status.configured) return null;

  const who = status.name ? `${status.name} (${status.username ?? ""})` : (status.username ?? "");

  let line: string;
  if (signingIn) line = t("hf.signIn.waiting");
  else if (status.signedIn) line = t("hf.signedInAs", { who });
  else if (status.needsSignIn) line = t("hf.needsSignIn", { who });
  else line = t("hf.signedOut");

  return (
    <div
      className="flex items-center justify-between gap-3 rounded-md border border-border bg-muted/30 p-3"
      data-testid="hf-account"
    >
      <div className="min-w-0">
        <p className="text-xs font-medium">{t("hf.title")}</p>
        <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground" data-testid="hf-account-line">
          {line}
        </p>
      </div>

      <div className="shrink-0">
        {signingIn ? (
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => useHfAccountStore.getState().cancelSignIn()}
          >
            <Loader2 className="h-3 w-3 animate-spin motion-reduce:animate-none" strokeWidth={1.5} />
            {t("hf.signIn.cancel")}
          </Button>
        ) : status.signedIn ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-7 text-xs"
            onClick={() => void useHfAccountStore.getState().signOut()}
          >
            {t("hf.signOut.button")}
          </Button>
        ) : (
          <Button
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={() => void useHfAccountStore.getState().signIn()}
          >
            {status.needsSignIn ? t("hf.signIn.again") : t("hf.signIn.button")}
          </Button>
        )}
      </div>
    </div>
  );
}
