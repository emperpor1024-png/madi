import { useState } from "preact/hooks";
import type { Approval, Message } from "../shared/types";
import { api } from "./api";
import { messageOf } from "./ui";

const SETTLED: Record<string, string> = {
  approved: "실행하는 중",
  unknown: "실행됐는지 알 수 없습니다",
  done: "승인함",
  failed: "승인했지만 실행하지 못했습니다",
  cancelled: "취소함",
};

export function ApprovalCard({ approval, onSettled }: {
  approval: Approval;
  onSettled(approval: Approval, message: Message): void;
}) {
  const [busy, setBusy] = useState<"approve" | "cancel" | null>(null);
  const [error, setError] = useState("");
  const { preview, status } = approval;
  const shownError = error || approval.error;
  const expired = status === "pending" && new Date(approval.expires_at) < new Date();
  const open = status === "pending" && !expired;

  async function decide(action: "approve" | "cancel") {
    setBusy(action);
    setError("");
    try {
      const result = await api.decide(approval.id, action);
      onSettled(result.approval, result.message);
    } catch (e) {
      setError(messageOf(e));
    }
    setBusy(null);
  }

  return (
    <section class={open ? "approval" : "approval settled"} aria-label={preview.title}>
      <h2>{preview.title}</h2>
      <dl>
        {preview.fields.map((field) => (
          <div key={field.label}><dt>{field.label}</dt><dd>{field.value}</dd></div>
        ))}
      </dl>
      {shownError && <p class="error" role="alert">{shownError}</p>}
      {open ? (
        <div class="actions">
          <button disabled={!!busy} onClick={() => decide("cancel")}>취소</button>
          <button class="seal" disabled={!!busy} onClick={() => decide("approve")}>
            {busy === "approve" ? "실행하는 중" : preview.confirm}
          </button>
        </div>
      ) : (
        <p class="verdict">{expired ? "시간이 지나 닫혔습니다" : SETTLED[status]}</p>
      )}
    </section>
  );
}
