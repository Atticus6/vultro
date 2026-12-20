import { useState } from "react";

import { Button } from "@vultro/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@vultro/ui/components/dialog";
import { useI18n } from "@/lib/i18n";

/**
 * Confirmation dialog for destructive actions.
 *
 * Irreversible actions such as deleting documents, clearing a table or removing a filter
 * go through this component so `window.confirm` does not look out of place in dark themes.
 * When `onConfirm` returns a Promise the button shows a loading state to prevent double submits.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  destructive = false,
  pending = false,
  agentConfirm,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  pending?: boolean;
  /**
   * What approving does, for agents: written for the person and set through
   * `data-agent-confirm` on the confirm button, so an agent must open the dialog and
   * then pass the approval gate instead of deleting on its own.
   */
  agentConfirm?: string;
  onConfirm: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const working = pending || busy;

  const handleConfirm = async () => {
    if (working) return;
    setBusy(true);
    try {
      await onConfirm();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[min(28rem,calc(100vw-2rem))]">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        <DialogFooter>
          <Button
            variant="outline"
            disabled={working}
            onClick={() => onOpenChange(false)}
          >
            {cancelLabel ?? t("common.cancel")}
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            data-agent-confirm={agentConfirm}
            disabled={working}
            onClick={() => void handleConfirm()}
          >
            {working ? t("confirm.working") : (confirmLabel ?? t("common.confirm"))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
