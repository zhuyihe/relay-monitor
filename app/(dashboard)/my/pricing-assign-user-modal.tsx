"use client";
// 独立用户切组 / 历史换回原组弹窗：复用 PricingAssignUserPanel。
import { useState } from "react";
import { Modal } from "antd";
import { PRICING_COPY as C } from "./pricing-copy";
import { PricingAssignUserPanel } from "./pricing-assign-user-panel";
import type { CustomerSearchHit, UserAssignmentRecord } from "./pricing-format";

export function PricingAssignUserModal({
  open,
  mode = "standalone",
  sellRate,
  availableTargetGroups,
  initialUser = null,
  lockedUserId = null,
  lockedUsername = null,
  lockedToGroup = null,
  expectedCurrentGroupForRevert = null,
  revertAssignmentId = null,
  onClose,
  onAssigned,
}: {
  open: boolean;
  mode?: "standalone" | "revert";
  sellRate: number;
  availableTargetGroups: string[];
  initialUser?: CustomerSearchHit | null;
  lockedUserId?: number | null;
  lockedUsername?: string | null;
  lockedToGroup?: string | null;
  expectedCurrentGroupForRevert?: string | null;
  revertAssignmentId?: number | null;
  onClose: () => void;
  onAssigned: (assignment?: UserAssignmentRecord) => void;
}) {
  const [busy, setBusy] = useState(false);

  return (
    <Modal
      open={open}
      onCancel={() => { if (!busy) onClose(); }}
      title={mode === "revert" ? C.revertModalTitle : C.assignModalTitle}
      width={720}
      destroyOnHidden
      mask={{ closable: !busy }}
      footer={null}
    >
      <PricingAssignUserPanel
        mode={mode}
        sellRate={sellRate}
        availableTargetGroups={availableTargetGroups}
        initialUser={initialUser}
        lockedUserId={lockedUserId}
        lockedUsername={lockedUsername}
        lockedToGroup={lockedToGroup}
        expectedCurrentGroupForRevert={expectedCurrentGroupForRevert}
        revertAssignmentId={revertAssignmentId}
        onBusyChange={setBusy}
        onAssigned={onAssigned}
        onClose={onClose}
      />
    </Modal>
  );
}
