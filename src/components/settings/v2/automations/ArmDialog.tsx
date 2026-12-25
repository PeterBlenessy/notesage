import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { toast } from 'sonner';
import { armAutomation, reviewableAgentSteps, writeScope } from '@/lib/automations/arm';
import type { Automation } from '@/lib/automations/types';
import { t } from '@/lib/i18n';

/**
 * Approve-to-arm review. Shows what the automation can write — and, for an
 * automation from a project folder, the prompts its agent steps will run —
 * before pinning its content hash (Task #8). Editing the automation later
 * changes the hash, so it auto-disarms and this re-prompts.
 */
export function ArmDialog({
  automation,
  onClose,
}: {
  automation: Automation | null;
  onClose: () => void;
}) {
  const agentSteps = automation ? reviewableAgentSteps(automation) : [];
  return (
    <AlertDialog open={automation !== null} onOpenChange={(open) => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Arm “{automation?.name}”?</AlertDialogTitle>
          <AlertDialogDescription>
            {agentSteps.length > 0 ? t("autos.armExplainAgent") : t("autos.armExplain")}
          </AlertDialogDescription>
        </AlertDialogHeader>

        {automation && (
          <div className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-xs">
            <div className="font-medium text-muted-foreground">{t("automation.canWriteTo")}</div>
            {writeScope(automation).map((s) => (
              <div key={s} className="font-mono break-all">
                {s}
              </div>
            ))}
          </div>
        )}

        {agentSteps.length > 0 && (
          <div className="space-y-1 rounded-md border border-border bg-muted/40 p-3 text-xs">
            <div className="font-medium text-muted-foreground">{t("autos.armAgentPrompts")}</div>
            <div className="max-h-48 space-y-2 overflow-y-auto">
              {agentSteps.map((s) => (
                <div key={s.id} className="font-mono break-words whitespace-pre-wrap">
                  {s.type === 'agent' ? s.prompt : ''}
                </div>
              ))}
            </div>
          </div>
        )}

        <AlertDialogFooter>
          <AlertDialogCancel>{t("automation.cancel")}</AlertDialogCancel>
          <AlertDialogAction
            onClick={async () => {
              if (automation) {
                try {
                  await armAutomation(automation);
                } catch (e) {
                  // Don't let the dialog close implying success when arming
                  // (SHA-256 hashing / store write) actually failed.
                  toast.error(`Couldn't arm automation: ${e instanceof Error ? e.message : e}`);
                  return;
                }
              }
              onClose();
            }}
          >
            {t("arm.title")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
