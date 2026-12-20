import { useSyncExternalStore } from "react";

import { ConfirmDialog } from "@/components/confirm-dialog";
import {
  currentAgentApproval,
  resolveAgentApproval,
  subscribeAgentApprovals,
} from "@/lib/agent-approval";
import { useI18n } from "@/lib/i18n";

/**
 * Human gate for agent actions marked `data-agent-confirm`.
 *
 * The bridge parks the step in `agent-approval.ts`; this component renders the
 * dashboard's own ConfirmDialog for the oldest request. Approving resolves the
 * bridge's `allow` promise with `true`, rejecting (or dismissing) with `false`,
 * so the step fails and nothing is changed behind the person's back.
 */
export function AgentApproval() {
  const { t } = useI18n();
  const approval = useSyncExternalStore(
    subscribeAgentApprovals,
    currentAgentApproval,
    () => null,
  );

  return (
    <ConfirmDialog
      open={approval !== null}
      onOpenChange={(open) => {
        if (!open && approval) resolveAgentApproval(approval.id, false);
      }}
      title={t("agent.confirmTitle")}
      description={approval?.message}
      confirmLabel={t("agent.confirmApprove")}
      cancelLabel={t("agent.confirmReject")}
      destructive
      onConfirm={() => {
        if (approval) resolveAgentApproval(approval.id, true);
      }}
    />
  );
}
