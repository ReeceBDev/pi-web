import { LitElement, css, html } from "lit";
import { customElement, property } from "lit/decorators.js";
import type { ToolExecutionPart } from "./shared";

/** The context relay handoff's banner in the chat. The handoff is the session's
 * sign-off, so it renders as its own always-open card — never a collapsed tool
 * line and never a row inside a collapsed event group (rbowen, 2026-12-22: the
 * old render put the handoff in a collapsed embed, so seeing that a handoff
 * happened meant opening things). The banner names the handoff document and,
 * once the call settles, shows the recording confirmation. */
@customElement("handoff-banner")
export class HandoffBanner extends LitElement {
  @property({ attribute: false }) execution: ToolExecutionPart | undefined;
  /** True while only the call is known and no result has landed yet. */
  @property({ attribute: false }) pending = false;

  override render() {
    // The harness records the relay_handoff stop as an error-status tool result
    // (block + terminate), so the status alone cannot tell failure from success;
    // the recording confirmation text is the truth of whether the handoff landed.
    const recorded = (this.execution?.resultText ?? "").startsWith("Handoff recorded");
    const failed = this.execution?.status === "error" && !recorded;
    const state = this.pending ? "pending" : failed ? "failed" : "recorded";
    const label = this.pending ? "Recording handoff…" : failed ? "Handoff failed" : "Handoff recorded";
    const path = handoffPathFromArgs(this.execution?.args);
    const note = this.execution?.resultText;
    return html`
      <section class=${`handoff ${state}`}>
        <div class="handoff-head"><span class="glyph" aria-hidden="true">⇄</span><strong>${label}</strong></div>
        ${path === undefined ? null : html`<code class="handoff-path">${path}</code>`}
        ${note === undefined || note === "" ? null : html`<div class="handoff-note">${note}</div>`}
      </section>
    `;
  }

  static override styles = css`
    :host {
      display: block;
    }
    .handoff {
      border: 1px solid var(--pi-border, #444);
      border-left: 4px solid var(--pi-accent, #7aa2f7);
      border-radius: 6px;
      padding: 10px 12px;
      background: var(--pi-surface-raised, rgba(122, 162, 247, 0.08));
    }
    .handoff.failed {
      border-left-color: var(--pi-danger, #f7768e);
      background: var(--pi-danger-surface, rgba(247, 118, 142, 0.08));
    }
    .handoff-head {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .glyph {
      font-weight: 700;
    }
    .handoff-path {
      display: block;
      margin-top: 6px;
      font-size: 0.85em;
      word-break: break-all;
      opacity: 0.85;
    }
    .handoff-note {
      margin-top: 6px;
      font-size: 0.85em;
      white-space: pre-wrap;
      opacity: 0.8;
    }
  `;
}

/** The handoff document path carried in the relay_handoff call's arguments. */
function handoffPathFromArgs(args: unknown): string | undefined {
  if (!isRecord(args)) return undefined;
  const path = args["handoffPath"];
  return typeof path === "string" && path !== "" ? path : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

declare global {
  interface HTMLElementTagNameMap {
    "handoff-banner": HandoffBanner;
  }
}
