// steps 面板：标题、进度和各步状态（plugin-api.md“面板”）。detail 经安全 Markdown 渲染，其余字段按纯文本显示。
import type { PanelContent } from "../lib/types.ts";
import { Markdown } from "./Message.tsx";
import { shortTime } from "./TimelinePanel.tsx";

type StepsContent = Extract<PanelContent, { type: "steps" }>;

const STATUS: Record<StepsContent["steps"][number]["status"], { mark: string; label: string }> = {
  pending: { mark: "○", label: "待开始" },
  active: { mark: "●", label: "进行中" },
  done: { mark: "✓", label: "已完成" },
  failed: { mark: "✕", label: "失败" },
  skipped: { mark: "–", label: "已跳过" },
};

export function StepsPanel({ content, onOpenNode }: { content: StepsContent; onOpenNode: (id: string) => void }) {
  const progress = content.progress;
  return (
    <div class="steps" data-testid="steps-panel">
      {content.title && <div class="steps-title" data-testid="steps-title">{content.title}</div>}
      {progress && (
        <div class="steps-progress" data-testid="steps-progress">
          {progress.total > 0 && <progress max={progress.total} value={progress.current} />}
          <span class="muted small">{progress.current} / {progress.total}</span>
        </div>
      )}
      {!content.steps.length && <div class="muted small">暂无步骤</div>}
      <ol class="steps-list">{content.steps.map((step) => {
        const status = STATUS[step.status];
        const nodeId = step.nodeId;
        return (
          <li key={step.id} class={"step st-" + step.status + (nodeId ? " clickable" : "")} data-testid="step" data-step-id={step.id} data-status={step.status}
            onClick={(e) => { if (nodeId && !(e.target as Element).closest("a")) onOpenNode(nodeId); }}>
            <span class="step-mark" aria-hidden="true">{status.mark}</span>
            <div class="step-main">
              <div class="step-head">
                <span class="step-title">{step.title}</span>
                <span class="step-status">{status.label}</span>
                <span class="spacer" />
                {step.time && <time class="muted small" title={step.time}>{shortTime(step.time)}</time>}
              </div>
              {step.detail && <Markdown text={step.detail} />}
            </div>
          </li>
        );
      })}</ol>
    </div>
  );
}
