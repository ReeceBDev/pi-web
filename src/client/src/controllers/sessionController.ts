import { api as defaultApi, type AskUserCloseResponse, type AskUserSubmission, type CommandResult, type ExtensionDialogAnswer, type ExtensionDialogCloseReason, type ExtensionDialogCloseResponse, type ExtensionDialogOutcome, type MessagePage, type PendingAskUser, type PendingExtensionDialog, type PromptAttachment, type QueuedSessionMessage, type SessionActivity, type SessionBulkFailure, type SessionCleanupExecuteResponse, type SessionInfo, type SessionModelCatalogEntry, type SessionModelScopeMode, type SessionRef, type SessionStatus, type SessionStreamSnapshot, type SessionTreeForkResult, type SessionTreeNavigateResult, type SessionTreeSnapshot, type SessionTreeSummaryChoice, type Workspace } from "../api";
import type { AppState, ClosedExtensionDialog } from "../appState";
import { BrowserErrorReporter, sessionBrowserErrorScope, workspaceBrowserErrorScope, type SessionBrowserErrorOwner } from "../browserErrors";
import { forgetCachedNewSession, isCachedNewSessionInfo, markCachedNewSessionInfo, mergeCachedNewSessions, rememberCachedNewSession, stripCachedNewSessionMarker } from "../cachedNewSessions";
import { isPipelineExecutionId, type PendingPipelineDecision, type PipelineApprovalBinding, type PipelineRevisionFeedback } from "../../../shared/pipelineApproval";
import { serverPipelineHistory, type PipelineChatHistory } from "../pipelineChatHistory";
import { forgetPipelineRunRow, isRestoredPipelineRunSession } from "../pipelineRunCatalog";
import { textMessage } from "../chatMessages";
import type { ChatLine, ChatPart, PipelineDecisionCard } from "../components/shared";
import { openPipelineRunEventStream, parsePipelineRunFrame, type PipelineCardFrame, type PipelineRunEventStream } from "../pipelineRunEvents";
import { machineSessionKey } from "../machineKeys";
import { isCreatingSessionId } from "../route";
import { clearDraft, moveDraft, saveDraft } from "../promptDraftStorage";
import { clearStagedAttachments, moveStagedAttachments } from "../promptAttachmentStaging";
import { clearAskDraft } from "../askDrafts";
import { ChatTranscriptStore } from "../chatTranscriptStore";
import { isHistoryTailSlice } from "../chatHistoryCache";
import { isShellInput } from "../inputModes";
import { fileCompletionInsertText } from "../promptCompletions";
import { SessionSocket, type GlobalSessionEvent, type SessionUiEvent } from "../sessionSocket";
import { isArchivableSessionInfo, isTransientNewSessionInfo } from "../sessionPersistence";
import { isSessionActive } from "../../../shared/activity";
import type { PromptAttachmentDelivery, SessionNotificationInboxEvent, SessionStartupProgressEvent } from "../../../shared/apiTypes";
import { InMemorySessionSelectionMemory, markSessionArchived, markSessionsArchived, selectPreferredSession, selectionAfterArchivingSession, selectionAfterArchivingSessions, shouldDeselectAfterArchivedCollapse, type SessionSelectionMemory } from "./sessionSelection";
import { selectedMachineId, type GetState, type NavigationDestinationOptions, type NavigationFreshness, type NavigationScope, type NavigationSelection, type SetState, type UpdateUrl } from "./types";
import { vanishDiag } from "../vanishDiagnostics";
import { TrailingRefreshCoordinator } from "./trailingRefreshCoordinator";

/** Why a workspace session-list refresh ran; every refresh that comes back
 * without the selected session logs this so the trigger is visible in the pi-web journal. */
export type VanishRefreshReason = "browser-resume" | "socket-reconnect" | "cleanup" | "unspecified";

const MESSAGE_PAGE_SIZE = 100;
const PENDING_SESSION_START_SCOPE = ["machine", "project", "workspace", "session"] as const;
const SESSION_RESTORE_SCOPE = ["machine", "project", "workspace", "session"] as const;

export interface SessionEventSocket {
  connect(
    session: SessionRef,
    onEvent: (event: SessionUiEvent) => void,
    onReconnect?: () => void,
    machineId?: string,
    onInitialOpen?: () => void,
  ): void;
  setHandler(onEvent: (event: SessionUiEvent) => void): void;
  close(): void;
}

export interface SessionNotificationSessionBridge {
  prepareSelectedSession(session: SessionInfo, machineId: string): void;
  clearSelectedSession(): void;
  refreshSelectedSession(session: SessionRef, machineId: string): Promise<void>;
  applyInboxEvent(machineId: string, event: SessionNotificationInboxEvent): void;
}

export interface PromptEditorTextReplacement {
  machineId: string;
  sessionId: string;
  text: string;
}

export interface SelectedSessionReady {
  machineId: string;
  session: SessionInfo;
}

export interface SessionControllerDependencies {
  api?: typeof defaultApi;
  pipelineHistory?: PipelineChatHistory;
  captureNavigation?: () => NavigationSelection;
  beginNavigationOperation?: (scope: readonly NavigationScope[]) => NavigationFreshness;
  socket?: SessionEventSocket;
  transcripts?: ChatTranscriptStore;
  notifications?: SessionNotificationSessionBridge;
  navigateToSession?: (session: SessionInfo | undefined, options?: NavigationDestinationOptions) => Promise<boolean>;
  replacePromptEditorText?: (replacement: PromptEditorTextReplacement) => void | Promise<void>;
  onSelectedSessionReady?: (selection: SelectedSessionReady) => void;
  onModelScopeChanged?: (revision: number) => void;
  /** Test hook: factory for the pipeline run-event stream; production opens
   * one EventSource to /api/pipeline-runs/events for every run on the page. */
  createPipelineEventStream?: (onFrame: (data: string) => void) => PipelineRunEventStream;
}

function isUnitWorktreePath(path: string): boolean {
  return path.includes("/units/") && path.includes("/worktrees/");
}

function listedWorkspaceForPath(state: { selectedProject?: { id: string } | undefined; workspacesByProjectId: Record<string, Workspace[]> }, path: string): Workspace | undefined {
  const projectId = state.selectedProject?.id;
  return projectId === undefined ? undefined : state.workspacesByProjectId[projectId]?.find((workspace) => workspace.path === path);
}

function shellWorkspaceForPath(selected: Workspace | undefined, path: string): Workspace | undefined {
  return selected === undefined ? undefined : { ...selected, path };
}

interface BulkSessionMutationResult {
  succeededIds: string[];
  failures: string[];
  generatedAt?: string;
}

type ClientPendingStartSessionInfo = SessionInfo & { clientPendingStart: true; machineId: string };

type QueuedPendingSessionSendInput =
  | { type: "prompt"; text: string; streamingBehavior?: "steer" | "followUp" | undefined; attachments?: PromptAttachment[] | undefined; delivery: PromptAttachmentDelivery; folder?: string | undefined }
  | { type: "shell"; text: string }
  | { type: "command"; text: string };

type QueuedPendingSessionSend = QueuedPendingSessionSendInput & { id: string };

interface PendingSessionStart {
  tempId: string;
  originWorkspace: Workspace;
  workspaceId: string;
  cwd: string;
  machineId: string;
  expectedNavigation: NavigationSelection;
  navigation?: NavigationFreshness | undefined;
  pendingUrlPublished: boolean;
  session: ClientPendingStartSessionInfo;
  queuedSends: QueuedPendingSessionSend[];
  discarded: boolean;
  /** Pipeline launch mode: no backend session is ever created; the first
   * prompt send POSTs /api/pipeline-runs instead. */
  pipeline?: boolean;
  /** Set while a pipeline run launch request is in flight (or succeeded, so
   * later sends only queue); reset on failure so the next send retries. */
  pipelineLaunchAttempted?: boolean;
  pipelineSubmission?: { requestId: string; goal: string };
  /** The launched pipeline run's id, learned from the launch ack; the key that
   * routes this row to the run's event frames and the target for the
   * status / approve / revise chat commands. */
  pipelineRunId?: string;
  pipelineExecutionRunId?: string;
  pipelineUnconfirmedDecision?: PendingPipelineDecision;
  /** Set on pending starts rebuilt from the server pipeline-chat catalog
   * after a reload: the row reconnects to an already-running run instead of
   * launching one, and its chat seeds a reconnect note. */
  pipelineRestored?: boolean;
  /** Chat lines shown in the pipeline row (goal, launch ack, command notes).
   * The row has no backend session of its own; the durable server transcript
   * plus this record carry the chat across reselects and reloads. */
  pipelineLines?: ChatLine[];
  pipelineHistoryId?: string;
  pipelineHistoryLoaded?: boolean;
  pipelineHistoryLoading?: boolean;
  pipelineOutbox?: Map<string, ChatLine>;
  pipelineSaving?: boolean;
  /** The live decision-card line: one stable line whose parts are rebuilt on
   * every event frame for the run. Also lives in pipelineLines. */
  pipelineCard?: ChatLine;
  /**
   * The real session id, learned from the daemon's `session.startup` events
   * long before the create request resolves. It is what lets the startup view
   * subscribe to the constructing session and answer its `session_start`
   * dialogs — the dialogs that gate the readiness the create request waits on.
   */
  backendSessionId?: string;
}

/** In-memory state for one pipeline run, keyed by projectRunId (the event
 * frame aggregate id). Fed only by the event stream and the launch ack; it
 * dies with the page — no storage, no polling. A page reload rebuilds it
 * from the worker's from=0 full replay. */
interface PipelineRunMemory {
  lifecycle: "started" | "finished";
  /** Latest transition's "to" phase; empty until the first transition frame. */
  phase: string;
  /** reasonCode of the finished transition; undefined while the run is live. */
  closeStatus?: string;
  /** Latest transition's worker-dispatch detail (the queue display). */
  detail?: string;
  /** The worker execution identity carried by newer transition frames. */
  executionRunId?: string;
  /** The run's open approval card; consumed/expired frames remove it. */
  card?: PipelineCardMemory | undefined;
}

/** The run's open card, with this client's decision bookkeeping: the buttons
 * stay disabled after a decision until a new revision (or question) opens. */
interface PipelineCardMemory {
  questionId: string;
  revision: number;
  artifactSha256?: string;
  stage?: string;
  /** `${questionId}@${revision}` keys decided from this client this page load. */
  decidedKeys: string[];
  /** The key with a decision request in flight. */
  decideInFlight?: string;
}

interface SuppressedCreatedSession {
  session: SessionInfo;
  machineId: string;
  parkedAt: number;
}

// A created-announcement is parked only to dedupe the window while its
// create request is in flight — a window that lasts seconds. A park older
// than this is stale (its create settled or its pending start leaked) and
// must stop stripping the session from workspace listings.
const SUPPRESSED_CREATED_TTL_MS = 60_000;

interface SelectedSessionRefreshBuffer {
  target: SelectedSessionRefreshTarget;
  events: SessionUiEvent[];
  pendingDialogs: PendingExtensionDialog[];
}

interface SelectedSessionRefreshTarget {
  session: SessionInfo;
  machineId: string;
  selectionSeq: number;
  errorOwner: SessionBrowserErrorOwner;
  navigation?: NavigationFreshness | undefined;
}

export interface SessionSelectionOptions {
  updateUrl?: boolean | undefined;
  preserveTreeDialog?: boolean | undefined;
  propagateRefreshError?: boolean | undefined;
  navigation?: NavigationFreshness | undefined;
}

export class SessionController {
  private readonly socket: SessionEventSocket;
  private readonly api: typeof defaultApi;
  private readonly pipelineHistory: PipelineChatHistory | undefined;
  private readonly transcripts: ChatTranscriptStore;
  private readonly notifications: SessionNotificationSessionBridge | undefined;
  private readonly navigateToSession: SessionControllerDependencies["navigateToSession"];
  private readonly replacePromptEditorText: SessionControllerDependencies["replacePromptEditorText"];
  private readonly onSelectedSessionReady: SessionControllerDependencies["onSelectedSessionReady"];
  private readonly onModelScopeChanged: SessionControllerDependencies["onModelScopeChanged"];
  private readonly captureNavigation: SessionControllerDependencies["captureNavigation"];
  private readonly beginNavigationOperation: SessionControllerDependencies["beginNavigationOperation"];
  private readonly browserErrors: BrowserErrorReporter;
  private readonly closedDialogsBySession = new Map<string, ClosedExtensionDialog[]>();
  private readonly createPipelineEventStream: SessionControllerDependencies["createPipelineEventStream"];
  /** One event stream for the whole page (all runs ride one stream; frames
   * route by projectRunId). Opened once in the constructor: the boot replay
   * rebuilds every run's memory before any row asks for it. */
  private pipelineEventStream: PipelineRunEventStream | undefined;
  /** In-memory run state keyed by projectRunId; see PipelineRunMemory. */
  private readonly pipelineRuns = new Map<string, PipelineRunMemory>();
  /** O(1) routing from an event frame's projectRunId to its open chat row. */
  private readonly pipelineRowsByRunId = new Map<string, PendingSessionStart>();
  private selectionSeq = 0;
  private disposed = false;
  // Join-time stream watermark for the selected session. `seq` is the
  // `SessionEventHub` sequence captured together with the seeded partial by the
  // stream snapshot: buffered/live events with `seq <= seq` are already reflected
  // in the committed history + seeded partial and must be dropped, so every event
  // applies exactly once. Reset whenever the selection changes.
  private streamWatermark: { sessionId: string; seq: number } | undefined;
  // Fingerprint of the last applied selected-session refresh, bound to that
  // selection: a poll whose page, status, and partial all match what is already
  // held skips the redundant merge, sessionStorage rewrite, and render. The
  // `selectionSeq` check retires it on any (re)selection, so a join always runs
  // the full path — it must re-seed the partial and the stream watermark onto
  // the fresh state baseline.
  private lastAppliedSelectedRefresh: { selectionSeq: number; partialJson: string } | undefined;
  private pendingTranscriptEvents: SessionUiEvent[] = [];
  private refreshEventBuffer: SelectedSessionRefreshBuffer | undefined;
  private pendingStatusBySession = new Map<string, SessionStatus>();
  private pendingActivityBySession = new Map<string, SessionActivity>();
  private pendingFrame: number | undefined;
  private pendingQueuedSendSeq = 0;
  private readonly pendingSessionStarts = new Map<string, PendingSessionStart>();
  private readonly suppressedCreatedSessions = new Map<string, SuppressedCreatedSession>();
  private readonly selectedSessionRefreshes = new TrailingRefreshCoordinator<string>();

  constructor(
    private readonly getState: GetState,
    private readonly setState: SetState,
    private readonly updateUrl: UpdateUrl,
    private readonly sessionSelection: SessionSelectionMemory = new InMemorySessionSelectionMemory(),
    deps: SessionControllerDependencies = {},
  ) {
    this.socket = deps.socket ?? new SessionSocket();
    this.api = deps.api ?? defaultApi;
    this.pipelineHistory = deps.pipelineHistory ?? (this.api === defaultApi ? serverPipelineHistory : undefined);
    this.transcripts = deps.transcripts ?? new ChatTranscriptStore();
    this.notifications = deps.notifications;
    this.navigateToSession = deps.navigateToSession;
    this.replacePromptEditorText = deps.replacePromptEditorText;
    this.onSelectedSessionReady = deps.onSelectedSessionReady;
    this.onModelScopeChanged = deps.onModelScopeChanged;
    this.captureNavigation = deps.captureNavigation;
    this.beginNavigationOperation = deps.beginNavigationOperation;
    this.createPipelineEventStream = deps.createPipelineEventStream;
    this.browserErrors = new BrowserErrorReporter(getState, setState);
    // Boot rebuild: open the aggregated run-event stream at construction so a
    // fresh boot (or a mid-run reload) replays the worker's full event history
    // from=0 and re-derives every run row and open card in memory — no browser
    // storage. Reconnects resume from Last-Event-ID on the same EventSource.
    this.openPipelineEventStream();
  }

  applyGlobalEvent(event: GlobalSessionEvent): void {
    if (event.type === "status.update") this.queueStatusUpdate(event.status);
    else if (event.type === "activity.update") this.queueActivityUpdate(event.activity);
    else if (event.type === "session.created") this.applyCreatedSession(event.session);
    else if (event.type === "session.name") this.applySessionName(event.sessionId, event.name);
    else if (event.type === "models.changed") this.onModelScopeChanged?.(event.revision);
    else if (event.type === "session.startup") this.queueStartupProgress(event);
  }

  dispose() {
    this.disposed = true;
    this.pipelineEventStream?.close();
    this.pipelineEventStream = undefined;
    this.selectionSeq += 1;
    this.socket.close();
    this.clearPendingUpdates();
  }

  clearActiveSession() {
    this.selectionSeq += 1;
    this.socket.close();
    this.notifications?.clearSelectedSession();
    this.streamWatermark = undefined;
    this.clearPendingUpdates();
    // Note: sendingPrompts is intentionally NOT cleared here. Deselecting a
    // session must not cancel the in-flight upload indicator of the session
    // that is still sending; the per-session entry is cleared by send()'s
    // finally block when the request settles.
    this.setState({ selectedSession: undefined, messages: [], messagePageStart: 0, messagePageEnd: 0, messagePageTotal: 0, isLoadingEarlierMessages: false, status: undefined, activity: undefined, pendingAsk: undefined, pendingDialogs: [], closedDialogs: [], availableThinkingLevels: [], treeDialog: undefined });
  }

  deselectSession(options?: { forgetRememberedSelection?: boolean | undefined; updateUrl?: boolean | undefined }) {
    const state = this.getState();
    const cwd = state.selectedSession?.cwd ?? state.selectedWorkspace?.path;
    if (options?.forgetRememberedSelection === true && cwd !== undefined) this.sessionSelection.forgetWorkspace(this.workspaceSelectionKey(cwd));
    this.clearActiveSession();
    if (options?.updateUrl !== false) this.updateUrl();
  }

  private async selectSessionAfterNavigation(session: SessionInfo, expected: NavigationSelection, options?: { updateUrl?: boolean | undefined }): Promise<void> {
    if (this.navigateToSession !== undefined) {
      await this.navigateToSession(session, {
        ...(options?.updateUrl === false ? { replace: true } : {}),
        expected,
      });
      return;
    }
    await this.selectSession(session, { updateUrl: options?.updateUrl });
  }

  private async clearSessionAfterNavigation(expected: NavigationSelection): Promise<void> {
    if (!this.navigationSelectionMatchesState(expected)) return;
    const cwd = this.getState().selectedSession?.cwd ?? this.getState().selectedWorkspace?.path;
    if (this.navigateToSession !== undefined) {
      if (cwd !== undefined) this.sessionSelection.forgetWorkspace(this.workspaceSelectionKey(cwd));
      await this.navigateToSession(undefined, { expected });
      return;
    }
    this.deselectSession({ forgetRememberedSelection: true });
  }

  async clearSelectionAfterArchivedCollapse(): Promise<void> {
    const state = this.getState();
    if (!shouldDeselectAfterArchivedCollapse(state.sessions, state.selectedSession)) return;
    await this.clearSessionAfterNavigation(this.navigationSelection());
  }

  async startSession(options?: { updateUrl?: boolean | undefined; cwd?: string | undefined; plain?: boolean; pipeline?: boolean }) {
    const machineId = selectedMachineId(this.getState());
    // Pipeline launches are machine-local only (same gate as the supervisor
    // unit path); a remote-machine "+ New Work" keeps today's flow.
    const pipeline = options?.pipeline === true && machineId === "local";
    const workspace = await this.workspaceForNewSession(options?.cwd, options?.plain === true, pipeline);
    if (!workspace) return;
    const pendingUrlPublished = options?.updateUrl !== false && !pipeline;
    const pending = this.createPendingSessionStart(workspace, machineId, this.navigationSelection(), pendingUrlPublished);
    if (pipeline) pending.pipeline = true;
    this.pendingSessionStarts.set(pending.tempId, pending);
    this.insertAndSelectPendingSession(pending.session, { updateUrl: options?.updateUrl });
    if (pipeline) {
      // Pipeline rows exist client-side only: no backend session is created.
      // The run's frames (replayed from zero on boot) and the server chat
      // catalog rebuild the row after a reload and keep driving the run.
      return;
    }
    // Persist the row before the backend answers: a reload mid-start (mobile tab
    // discard) otherwise loses the session entirely — the client never learned
    // its id and empty sessions are invisible to server listings.
    rememberCachedNewSession(pending.session, machineId);
    // The creation route is the handoff identity, not the previously selected session.
    if (pendingUrlPublished) pending.expectedNavigation = this.navigationSelection();
    // Start the freshness window after the pending-row URL publication. The
    // publication is part of this operation's setup. The URL guard authorizes
    // published-token handoffs; freshness also protects unpublished starts.
    pending.navigation = this.beginNavigationOperation?.(PENDING_SESSION_START_SCOPE);
    try {
      const session = await this.api.startSession(workspace.path, machineId, pending.tempId);
      // No catalog wait here, not even for unit sessions: the backend session
      // exists once startSession returns, sends target it by id, and the
      // supervisor's create_done is the worktree verification. The workspace
      // listing is sidebar data; the reconcile below navigates by session and
      // works whether or not the new worktree is listed yet. Waiting on the
      // listing parked the user's first prompt for seconds (measured p90 3.1s,
      // max 9.6s on the live box — rbowen decision 2026-11-08: proceed
      // immediately, sidebar catches up whenever).
      await this.resolvePendingSessionStart(pending.tempId, session);
    } catch (error) {
      this.failPendingSessionStart(pending.tempId, error);
    }
  }

  /** + New Work on the local machine: a non-unit workspace first becomes a unit
   * (session supervisor create) so the new chat runs in the unit's primary
   * worktree. Supervisor failures fall back to the plain local session. The
   * path swap happens before the pending start so selection, navigation, and
   * queued sends all target the unit workspace from the first published row.
   * Pipeline launches skip the supervisor entirely: the chat row opens on the
   * repo workspace and the run is launched on the first send. */
  private async workspaceForNewSession(cwd: string | undefined, plain: boolean, pipeline: boolean): Promise<Workspace | undefined> {
    const state = this.getState();
    const listed = cwd === undefined
      ? state.selectedWorkspace
      : listedWorkspaceForPath(state, cwd) ?? shellWorkspaceForPath(state.selectedWorkspace, cwd);
    if (!listed) return undefined;
    const machineId = selectedMachineId(state);
    if (plain || pipeline || machineId !== "local" || isUnitWorktreePath(listed.path)) return listed;
    try {
      const unit = await this.api.supervisorUnit(listed.path);
      if (unit.unit !== undefined) return listed;
      const created = await this.api.supervisorCreateUnit(listed.path);
      return { ...listed, path: created.worktreePath };
    } catch {
      return listed;
    }
  }

  /** Open a new chat in an existing unit worktree (sessions bar menu action). */
  async startSessionAt(path: string): Promise<void> {
    await this.startSession({ cwd: path });
  }

  /** Create an additional worktree in the unit owning the session's cwd, then
   * open a new chat there. */
  async addWorktree(session: SessionInfo): Promise<void> {
    try {
      const created = await this.api.supervisorAddWorktree(session.cwd);
      await this.startSessionAt(created.worktreePath);
    } catch (error) {
      this.setState({ error: errorMessage(error) });
    }
  }

  /** True when the supervisor owns the session's cwd (sessions bar menu gate). */
  async isSupervisorUnitPath(cwd: string): Promise<boolean> {
    try {
      return (await this.api.supervisorUnit(cwd)).unit !== undefined;
    } catch {
      return false;
    }
  }

  preferredSession(cwd: string, sessions: SessionInfo[], targetSessionId: string | undefined): SessionInfo | undefined {
    if (isCreatingSessionId(targetSessionId)) {
      const pending = this.pendingSessionStarts.get(targetSessionId);
      if (pending !== undefined && !pending.discarded && pending.cwd === cwd && this.isCurrentPendingStart(pending)) return pending.session;
      // No live pending start: the row was restored from cached-new storage
      // after a reload mid-start. Fall through so route restore selects it;
      // selecting an unknown session id routes into the 404 recreation path.
    }
    return selectPreferredSession(sessions, { targetSessionId, latestSessionId: this.sessionSelection.latestSessionId(this.workspaceSelectionKey(cwd)) });
  }

  async selectSession(session: SessionInfo, options?: SessionSelectionOptions) {
    if (this.disposed || !navigationIsCurrent(options?.navigation)) return;
    if (isClientPendingStartSessionInfo(session)) {
      this.selectClientPendingStartSession(session, options);
      return;
    }
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    this.sessionSelection.rememberSession({ ...session, cwd: this.workspaceSelectionKey(session.cwd) });
    const seq = ++this.selectionSeq;
    this.socket.close();
    this.streamWatermark = undefined;
    this.clearPendingUpdates();
    this.notifications?.prepareSelectedSession(session, machineId);
    const transcriptKey = this.sessionCacheKey(session.id);
    const cached = this.transcripts.cachedView(transcriptKey);
    this.setState({
      selectedSession: session,
      ...cached,
      isLoadingEarlierMessages: false,
      ...(options?.preserveTreeDialog === true ? {} : { treeDialog: undefined }),
      status: session.archived === true ? undefined : this.getState().sessionStatuses[session.id],
      activity: session.archived === true ? undefined : this.getState().sessionActivities[session.id],
      pendingAsk: session.archived === true ? undefined : this.getState().sessionStatuses[session.id]?.pendingAsk,
      pendingDialogs: session.archived === true ? [] : (this.getState().sessionStatuses[session.id]?.pendingDialogs ?? []),
      closedDialogs: this.closedDialogsBySession.get(this.sessionCacheKey(session.id)) ?? [],
      availableThinkingLevels: [],
    });
    let socketConnected = false;
    try {
      if (session.archived === true) {
        const page = await this.api.messages(session, { limit: MESSAGE_PAGE_SIZE }, machineId);
        if (seq !== this.selectionSeq || this.getState().selectedSession?.id !== session.id || !navigationIsCurrent(options?.navigation)) return;
        const history = this.transcripts.mergeHistory(transcriptKey, page);
        this.setState({ ...history, isLoadingEarlierMessages: false, status: undefined, activity: undefined, pendingAsk: undefined, pendingDialogs: [], closedDialogs: [] });
        this.onSelectedSessionReady?.({ machineId, session });
        if (options?.updateUrl !== false) this.updateUrl();
        return;
      }
      this.socket.connect(
        session,
        (event) => { this.applyEvent(event); },
        () => { void this.refreshSelectedSession(session.id); },
        machineId,
        () => { void this.notifications?.refreshSelectedSession(session, machineId); },
      );
      socketConnected = true;
      const refreshTarget: SelectedSessionRefreshTarget = {
        session,
        machineId,
        selectionSeq: seq,
        errorOwner,
        ...(options?.navigation === undefined ? {} : { navigation: options.navigation }),
      };
      await this.requestSelectedSessionRefresh(refreshTarget);
      if (!this.isCurrentRefreshTarget(refreshTarget) || !navigationIsCurrent(options?.navigation)) return;
      void this.refreshAvailableThinkingLevels();
      this.onSelectedSessionReady?.({ machineId, session });
      if (options?.updateUrl !== false) this.updateUrl();
    } catch (error) {
      const navigationCurrent = navigationIsCurrent(options?.navigation);
      if (!navigationCurrent
        || seq !== this.selectionSeq
        || this.getState().selectedSession?.id !== session.id) {
        // Scoped browser errors remain owned by the request's captured session
        // and are naturally hidden after navigation to another context.
        this.reportSessionError(session, machineId, error, errorOwner);
        // Tree navigation still needs to know when a same-session reselection's
        // shared trailing refresh failed, even though this selection is stale.
        if (options?.propagateRefreshError === true && navigationCurrent && this.isSelectedSessionIdentity(session.id, machineId)) throw error;
        return;
      }
      if (isCachedNewSessionInfo(session) && isSessionNotFoundError(error)) {
        await this.recreateCachedNewSession(session, options, seq, errorOwner);
        return;
      }
      this.reportSessionError(session, machineId, error, errorOwner);
      if (options?.propagateRefreshError === true) throw error;
    } finally {
      // A newer URL selection can retire this join before its replacement has
      // reached the controller. Release our socket in that gap, but
      // never close a socket already owned by a newer controller selection.
      if (socketConnected && !navigationIsCurrent(options?.navigation)
        && this.isCurrentSessionSelection(session.id, machineId, seq)) {
        this.socket.close();
      }
    }
  }

  async loadEarlierMessages() {
    const state = this.getState();
    const session = state.selectedSession;
    if (!session || state.isLoadingEarlierMessages || state.messagePageStart <= 0) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    this.setState({ isLoadingEarlierMessages: true });
    try {
      const page = await this.api.messages(session, { before: state.messagePageStart, limit: MESSAGE_PAGE_SIZE }, machineId);
      if (this.getState().selectedSession?.id !== session.id) return;
      const history = this.transcripts.mergeHistory(this.sessionCacheKey(session.id), page);
      this.setState(history);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    } finally {
      if (this.getState().selectedSession?.id === session.id) this.setState({ isLoadingEarlierMessages: false });
    }
  }

  async send(text: string, streamingBehavior?: "steer" | "followUp", attachments?: PromptAttachment[], delivery: PromptAttachmentDelivery = "inline", folder?: string) {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;

    const trimmed = text.trim();
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    if (isClientPendingStartSessionInfo(session)) {
      if (!hasAttachments && trimmed.startsWith("/")) this.enqueuePendingSessionSend(session, { type: "command", text });
      else if (!hasAttachments && isShellInput(text)) this.enqueuePendingSessionSend(session, { type: "shell", text });
      else this.enqueuePendingSessionSend(session, { type: "prompt", text, streamingBehavior, attachments, delivery, folder });
      return;
    }
    if (!hasAttachments && trimmed.startsWith("/")) return this.runCommand(text);
    if (!hasAttachments && isShellInput(text)) return this.runShell(text);

    // Capture the originating session/machine/context before any await so the
    // request, its sending indicator, and any failure stay bound to the right
    // session even if the user navigates elsewhere mid-upload.
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    await this.deliverPromptToSession(session, text, streamingBehavior, attachments, delivery, folder, machineId, { markSending: hasAttachments }, errorOwner);
  }

  private markSendingPrompt(sessionId: string, sending: boolean): void {
    const current = this.getState().sendingPrompts;
    if (sending) {
      if (current[sessionId] !== true) this.setState({ sendingPrompts: { ...current, [sessionId]: true } });
    } else if (sessionId in current) {
      this.setState({ sendingPrompts: omitKey(current, sessionId) });
    }
  }

  async runShell(text: string) {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;
    if (isClientPendingStartSessionInfo(session)) {
      this.enqueuePendingSessionSend(session, { type: "shell", text });
      return;
    }
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    await this.deliverShellToSession(session, text, machineId, { optimisticLine: true }, errorOwner);
  }

  async runCommand(text: string) {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;
    if (isClientPendingStartSessionInfo(session)) {
      this.enqueuePendingSessionSend(session, { type: "command", text });
      return;
    }
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    await this.deliverCommandToSession(session, text, machineId, { applyResult: true }, errorOwner);
  }

  private enqueuePendingSessionSend(session: ClientPendingStartSessionInfo, input: QueuedPendingSessionSendInput): void {
    const pending = this.pendingSessionStarts.get(session.id);
    if (pending === undefined || pending.discarded) {
      const errorOwner = pending === undefined ? this.captureSessionErrorOwner(session) : this.captureSessionErrorOwner(session, pending.originWorkspace);
      this.reportSessionError(session, session.machineId, "The backend session is not ready for queued sends. Copy your message before discarding this failed start.", errorOwner);
      return;
    }
    const queued: QueuedPendingSessionSend = { ...input, id: `pending-send-${String(++this.pendingQueuedSendSeq)}` };
    const pipelineCommand = pending.pipeline === true && pending.pipelineLaunchAttempted === true ? pipelineCommandOf(queued) : undefined;
    if (pipelineCommand !== undefined) {
      // A launched pipeline row has no backend transcript to receive prompts;
      // status / approve / revise drive the run instead of queueing.
      void this.runPipelineCommand(pending, queued, pipelineCommand);
      return;
    }
    if (pending.pipeline === true && pending.pipelineLaunchAttempted === true) {
      // A launched pipeline row has no backend session that could ever
      // consume further sends; free text gets an honest note, not a queue.
      this.appendPipelineLines(pending, [
        textMessage("user", queued.text),
        textMessage("system", "This chat drives the pipeline run · decide on the run's cards"),
      ]);
      return;
    }
    pending.queuedSends.push(queued);
    if (pending.pipeline === true) this.maybeLaunchPipelineRun(pending, queued);
    const state = this.getState();
    const current = state.clientQueuedSessionMessages[session.id] ?? [];
    const activity = pending.pipeline === true
      ? pipelineLaunchPendingActivity(session.id)
      : creatingPendingSessionActivity(session.id, pending.queuedSends.length);
    this.setState({
      clientQueuedSessionMessages: { ...state.clientQueuedSessionMessages, [session.id]: [...current, queuedSessionMessagePreview(queued)] },
      sessionActivities: { ...state.sessionActivities, [session.id]: activity },
      activity: state.selectedSession?.id === session.id ? activity : state.activity,
      error: "",
    });
    if (pending.pipeline === true) this.maybeLaunchPipelineRun(pending, queued);
  }

  /** Launch the pipeline run for a pending row's first prompt send. The
   * message is NOT prompt-fed into any backing session; the run ack (or
   * failure) renders as a system note in the open chat. */
  private maybeLaunchPipelineRun(pending: PendingSessionStart, queued: QueuedPendingSessionSend): void {
    if (queued.type !== "prompt" || pending.pipelineLaunchAttempted === true) return;
    pending.pipelineLaunchAttempted = true;
    void this.launchPipelineRun(pending, queued);
  }

  private async launchPipelineRun(pending: PendingSessionStart, queued: QueuedPendingSessionSend): Promise<void> {
    const text = queued.type === "prompt" ? queued.text : "";
    let launched = false;
    let line: ChatLine;
    try {
      // The in-memory submission identity makes an uncertain launch retry the
      // SAME request within this page view (the server catalog registers the
      // run on launch, so no browser-storage copy is needed).
      const submission = (pending.pipelineSubmission ??= { requestId: crypto.randomUUID(), goal: text });
      pending.pipelineHistoryId = submission.requestId;
      this.appendPipelineLines(pending, [{ ...textMessage("user", text), ...(submission.goal === text ? { pipelineId: "goal" } : {}) }]);
      if (submission.goal !== text) throw new Error("This submission already has a goal. Resend the original message to retry, or use New Work for a different task.");
      const result = await this.api.pipelineRun(pending.cwd, text, submission.requestId);
      launched = result.ok;
      if (result.ok) {
        pending.pipelineRunId = result.projectRunId;
        if (isPipelineExecutionId(result.executionRunId)) pending.pipelineExecutionRunId = result.executionRunId;
        this.saveServerChat(pending, pending.pipelineLines ?? []);
      }
      line = result.ok
        ? textMessage("system", `Pipeline run started · ${result.projectRunId} · decision cards post here`)
        : result.reason === "chat_save_pending"
          ? textMessage("system", result.detail)
          : textMessage("system", `Pipeline run failed · ${result.reason}${result.detail === "" ? "" : ` · ${result.detail}`}`);
    } catch (error) {
      line = textMessage("system", `Pipeline run failed · ${errorMessage(error)}`);
    }
    if (!launched) pending.pipelineLaunchAttempted = false;
    const index = pending.queuedSends.indexOf(queued);
    if (index >= 0) pending.queuedSends.splice(index, 1);
    this.dropNextQueuedSessionMessage(pending.tempId);
    if (launched && pending.pipelineRunId !== undefined) {
      // Promote the row to its run id, then index it for the event frames:
      // registerPipelineRunRow seeds the in-memory run entry, opens the shared
      // stream, and renders the (initially idle) card line.
      this.promotePipelineRow(pending);
      this.registerPipelineRunRow(pending.pipelineRunId, pending);
    }
    this.appendPipelineLines(pending, [line]);
  }

  private promotePipelineRow(pending: PendingSessionStart): void {
    const runId = pending.pipelineRunId;
    if (runId === undefined || pending.discarded || pending.tempId === runId) return;
    const tempId = pending.tempId;
    const state = this.getState();
    const session = { ...pending.session, id: runId, path: "pi-web://pipeline-run/" + runId };
    pending.tempId = runId;
    pending.session = session;
    this.pendingSessionStarts.delete(tempId);
    this.pendingSessionStarts.set(runId, pending);
    const selected = state.selectedSession?.id === tempId;
    const sessionActivities = Object.fromEntries(Object.entries(state.sessionActivities).filter(([id]) => id !== tempId));
    this.setState({
      sessions: state.sessions.map((row) => row.id === tempId ? session : row),
      sessionActivities,
      ...(selected ? { selectedSession: session } : {}),
    });
    if (selected) {
      this.sessionSelection.rememberSession({ ...session, cwd: this.workspaceSelectionKey(session.cwd) });
      this.updateUrl({ replace: true });
    }
  }

  /** After a successful launch the row's activity names the run — the old
   * "Creating session · waiting for the backend session" label would lie
   * forever, because a pipeline row never gets a backend session. */
  private showPipelineRunActivity(pending: PendingSessionStart): void {
    if (pending.discarded || pending.pipelineRunId === undefined) return;
    const activity = pipelineRunActivity(pending.tempId, pending.pipelineRunId);
    const state = this.getState();
    this.setState({
      sessionActivities: { ...state.sessionActivities, [pending.tempId]: activity },
      activity: state.selectedSession?.id === pending.tempId ? activity : state.activity,
    });
  }

  /** Commit each visible change to its run even when another chat is selected. */
  private appendPipelineLines(pending: PendingSessionStart, lines: ChatLine[]): void {
    if (pending.discarded) return;
    const transcript = [...(pending.pipelineLines ?? [])];
    const changes: ChatLine[] = [];
    for (const input of lines) {
      const id = input.pipelineId ?? crypto.randomUUID();
      const index = transcript.findIndex(row => row.pipelineId === id);
      const old = transcript[index];
      if (old && JSON.stringify(old.parts) === JSON.stringify(input.parts)) continue;
      const stamp = old?.meta?.timestamp ?? input.meta?.timestamp ?? new Date().toISOString();
      const order = old?.pipelineOrder ?? Math.max(Date.now() * 1000, (transcript.at(-1)?.pipelineOrder ?? 0) + 1);
      const version = Math.max(Date.now() * 1000, (old?.pipelineVersion ?? old?.pipelineOrder ?? 0) + 1);
      // Stamp in place: callers hold the line's identity (updatePipelineCardLine
      // keeps the card line object in pending.pipelineCard and mutates its parts
      // on every frame), so a clone here would desync the card from its row.
      input.pipelineId = id;
      input.pipelineOrder = order;
      input.pipelineVersion = version;
      input.meta = { ...input.meta, timestamp: stamp };
      if (index < 0) transcript.push(input);
      else transcript[index] = input;
      changes.push(input);
    }
    if (changes.length === 0) return;
    pending.pipelineLines = transcript;
    this.saveServerChat(pending, changes);
    if (this.getState().selectedSession?.id === pending.tempId) {
      this.setState({ messages: transcript });
    }
  }

  /** Send changed rows in order. A failed batch stays queued for the next save or reopen. */
  private saveServerChat(pending: PendingSessionStart, lines: ChatLine[]): void {
    const store = this.pipelineHistory;
    const run = pending.pipelineRunId;
    if (!store || run === undefined || pending.discarded) return;
    const outbox = pending.pipelineOutbox ??= new Map();
    for (const row of lines) if (row.pipelineId !== undefined) outbox.set(row.pipelineId, row);
    if (pending.pipelineSaving === true || outbox.size === 0) return;
    pending.pipelineSaving = true;
    void (async () => {
      try {
        while (outbox.size && !pending.discarded) {
          const batch: ChatLine[] = [];
          let bytes = 0;
          for (const row of outbox.values()) {
            const length = new TextEncoder().encode(JSON.stringify(row)).length;
            if (batch.length > 0 && (batch.length >= 32 || bytes + length > 1024 * 1024)) break;
            batch.push(row);
            bytes += length;
          }
          await store.save(run, batch);
          for (const row of batch) if (row.pipelineId !== undefined && outbox.get(row.pipelineId) === row) outbox.delete(row.pipelineId);
        }
      } catch {
        if (this.getState().selectedSession?.id === pending.tempId) this.setState({ error: "Server chat save is pending. Reopening this run will retry." });
      } finally { pending.pipelineSaving = false; }
    })();
  }

  private loadServerChat(pending: PendingSessionStart): void {
    const store = this.pipelineHistory;
    const run = pending.pipelineRunId;
    if (run === undefined || !store || pending.pipelineHistoryLoaded === true || pending.pipelineHistoryLoading === true || pending.discarded) return;
    pending.pipelineHistoryLoading = true;
    void store.load(run).then(saved => {
      if (pending.discarded || this.disposed) return;
      const local = pending.pipelineLines ?? [];
      const rows = new Map(local.map(row => [row.pipelineId, row]));
      const fetched: ChatLine[] = [];
      for (const stored of saved) {
        const cached = rows.get(stored.pipelineId);
        let row = stored;
        if (cached) {
          const useStoredBody = cached !== pending.pipelineCard &&
            ((stored.pipelineVersion ?? 0) > (cached.pipelineVersion ?? 0) || (stored.pipelineId === "goal" && cached.pipelineVersion === 0));
          if (!useStoredBody) {
            // A live status can beat history back to a fresh browser. Keep its controls
            // but put the card at the original time and position recorded by the server.
            if (stored.pipelineId === "goal" && stored.pipelineVersion === 0) continue;
            if (stored.pipelineOrder === undefined || stored.meta?.timestamp === undefined ||
                (stored.pipelineOrder === cached.pipelineOrder && stored.meta.timestamp === cached.meta?.timestamp)) continue;
            row = { ...cached, pipelineOrder: stored.pipelineOrder, meta: { ...cached.meta, timestamp: stored.meta.timestamp } };
            if (cached === pending.pipelineCard) pending.pipelineCard = row;
          }
        }
        rows.set(row.pipelineId, row);
        fetched.push(row);
      }
      if (fetched.length) {
        const merged = [...rows.values()].sort((a, b) => (a.pipelineOrder ?? 0) - (b.pipelineOrder ?? 0));
        pending.pipelineLines = merged;
        if (this.getState().selectedSession?.id === pending.tempId) this.setState({ messages: merged });
      }
      pending.pipelineHistoryLoaded = true;
      const acknowledged = new Map(saved.map(row => [row.pipelineId, row.pipelineVersion ?? 0]));
      this.saveServerChat(pending, [...rows.values()].filter(row => !acknowledged.has(row.pipelineId) || (row.pipelineVersion ?? 0) > (acknowledged.get(row.pipelineId) ?? 0)));
    }).catch(() => {
      if (this.getState().selectedSession?.id === pending.tempId) this.setState({ error: "Server chat history is unavailable. Showing the saved browser copy." });
    }).finally(() => { pending.pipelineHistoryLoading = false; });
  }

  /** One-shot status / approve / revise against the launched run. The command
   * itself is never queued; its result renders as a system note. */
  private async runPipelineCommand(pending: PendingSessionStart, queued: QueuedPendingSessionSend, command: "status" | "approve" | "revise"): Promise<void> {
    const text = queued.type === "prompt" ? queued.text : "";
    const runId = pending.pipelineRunId;
    this.appendPipelineLines(pending, [textMessage("user", text)]);
    let line: ChatLine;
    if (runId === undefined) {
      line = textMessage("system", "Pipeline command failed · no run id recorded for this chat");
    } else if (command === "status") {
      // Rendered from the event-stream memory; no status CLI round-trip.
      const memory = this.pipelineRuns.get(runId);
      line = textMessage("system", memory ? "Pipeline status · " + runId + " · " + pipelineStatusSummary(memory) : "Waiting for pipeline status");
    } else if (command === "revise") {
      line = textMessage("system", "Open the decision card and enter the correction you want the next worker to make.");
    } else {
      // A card-less submission decides the run's CURRENT open card server-side
      // (the card frames carry no binding identity to forward).
      await this.submitPipelineDecision(command, runId);
      return;
    }
    this.appendPipelineLines(pending, [line]);
  }

  /** Approve/revise the open card from its buttons (the card UI, not typed
   * commands). Receipt renders as a note; the decided question's buttons stay
   * disabled until a new revision (or question) opens. The submission is
   * decision-ONLY: card frames carry no binding identity, so the server binds
   * the run's CURRENT open card. */
  async submitPipelineDecision(decision: "approve" | "revise", runId: string, binding?: PipelineApprovalBinding, feedback?: PipelineRevisionFeedback): Promise<void> {
    const session = this.getState().selectedSession;
    const pending = session === undefined ? undefined : this.pendingSessionStarts.get(session.id);
    if (pending?.pipelineRunId !== runId || pending.discarded) return;
    const memoryCard = this.pipelineRuns.get(runId)?.card;
    if (memoryCard === undefined || memoryCard.decideInFlight !== undefined) return;
    const key = `${memoryCard.questionId}@${String(memoryCard.revision)}`;
    const cardPart = pending.pipelineCard?.parts[0];
    const card = cardPart?.type === "pipelineCard" ? cardPart.card : undefined;
    const unconfirmed = pending.pipelineUnconfirmedDecision;
    const retrying = unconfirmed?.decision === decision && (unconfirmed.feedback ?? undefined) === (feedback ?? undefined);
    if (!retrying && (memoryCard.decidedKeys.includes(key) || card?.decided === true)) return;
    const submission: PendingPipelineDecision = { ...(binding === undefined ? {} : { binding }), decision, ...(feedback ? { feedback } : {}) };
    if (binding !== undefined || unconfirmed !== undefined) pending.pipelineUnconfirmedDecision = submission;
    memoryCard.decideInFlight = key;
    this.updatePipelineCardLine(pending, runId);
    try {
      const result = feedback ? await this.api.pipelineRunDecision(runId, decision, binding, feedback)
        : await this.api.pipelineRunDecision(runId, decision, binding);
      if (result.ok) memoryCard.decidedKeys = [...memoryCard.decidedKeys, key];
      if (result.ok || result.reason === "stale-card" || result.reason === "invalid-feedback") delete pending.pipelineUnconfirmedDecision;
      this.appendPipelineLines(pending, [result.ok
        ? textMessage("system", "Pipeline decision accepted · " + pipelineDecisionSummary(result.receipt))
        : textMessage("system", "Pipeline decision could not be confirmed · " + result.reason + (result.detail !== "" ? " · " + result.detail : ""))]);
    } catch (error) {
      this.appendPipelineLines(pending, [textMessage("system", "Pipeline decision acknowledgement pending · " + errorMessage(error))]);
    } finally {
      delete memoryCard.decideInFlight;
      if (!this.disposed && this.pendingSessionStarts.get(pending.tempId) === pending) {
        this.updatePipelineCardLine(pending, runId);
      }
    }
  }

  /** Attach a launched run to this page: seed the registry entry, index the
   * row for O(1) frame routing, open the shared event stream, and render the
   * (initially idle) card line. */
  private registerPipelineRunRow(runId: string, pending: PendingSessionStart): void {
    if (!this.pipelineRuns.has(runId)) this.pipelineRuns.set(runId, { lifecycle: "started", phase: "" });
    this.pipelineRowsByRunId.set(runId, pending);
    this.openPipelineEventStream();
    this.showPipelineRunActivity(pending);
    this.updatePipelineCardLine(pending, runId);
  }

  /** Open the one-per-page EventSource subscription. All runs ride a single
   * stream; frames route by projectRunId. The browser reconnects on its own
   * when the server ends the stream. */
  private openPipelineEventStream(): void {
    if (this.pipelineEventStream !== undefined || this.disposed) return;
    // Node test runs construct the controller without the injected factory
    // and have no EventSource; browsers always do, so the boot replay there
    // is unaffected.
    if (this.createPipelineEventStream === undefined && typeof EventSource === "undefined") return;
    this.pipelineEventStream = (this.createPipelineEventStream ?? openPipelineRunEventStream)((data) => { this.applyPipelineRunFrame(data); });
  }

  /** Apply one pipeline run-event frame. ANY transition of a known-or-unknown
   * run opens/updates its memory — the boot replay must re-derive runs from
   * replayed transitions alone (real replays carry lifecycle only on some
   * frames), a "finished" transition closes the run (and drops its card), and
   * card frames open, update, or remove the approval card. Frames route by
   * the aggregate id — the projectRunId — and the run's open row (if any)
   * re-renders. */
  private applyPipelineRunFrame(data: string): void {
    const frame = parsePipelineRunFrame(data);
    if (frame === undefined) return;
    if (frame.kind === "transition") {
      this.applyPipelineTransition(frame.runId, this.openPipelineRunMemory(frame.runId), frame);
    } else {
      const memory = this.pipelineRuns.get(frame.runId);
      if (memory !== undefined) this.applyPipelineCardFrame(memory, frame.card);
    }
    const pending = this.pipelineRowsByRunId.get(frame.runId);
    if (pending !== undefined) this.updatePipelineCardLine(pending, frame.runId);
  }

  private openPipelineRunMemory(runId: string): PipelineRunMemory {
    const existing = this.pipelineRuns.get(runId);
    if (existing !== undefined) return existing;
    const fresh: PipelineRunMemory = { lifecycle: "started", phase: "" };
    this.pipelineRuns.set(runId, fresh);
    return fresh;
  }

  private applyPipelineTransition(runId: string, memory: PipelineRunMemory, frame: { lifecycle: "started" | "finished" | undefined; to: string | undefined; reasonCode: string | undefined; detail: string | undefined; executionRunId: string | undefined }): void {
    if (frame.detail !== undefined) memory.detail = frame.detail;
    if (frame.executionRunId !== undefined) memory.executionRunId = frame.executionRunId;
    if (frame.lifecycle === "finished") {
      memory.lifecycle = "finished";
      memory.closeStatus = frame.reasonCode ?? "unknown";
      memory.card = undefined;
      const pending = this.pipelineRowsByRunId.get(runId);
      if (pending !== undefined) this.appendPipelineLines(pending, [{ ...textMessage("system", `Pipeline run closed · ${memory.closeStatus}`), pipelineId: "closed:" + (memory.executionRunId ?? runId) }]);
      return;
    }
    if (frame.to === undefined || memory.phase === frame.to) return;
    memory.phase = frame.to;
    const pending = this.pipelineRowsByRunId.get(runId);
    if (pending !== undefined && memory.lifecycle === "started") this.appendPipelineLines(pending, [textMessage("system", `Pipeline phase · ${frame.to}`)]);
  }

  private applyPipelineCardFrame(memory: PipelineRunMemory, card: PipelineCardFrame): void {
    if (card.state !== "open") {
      // consumed / expired: the question is settled — drop the card so the
      // row's card line falls back to its idle text.
      memory.card = undefined;
      return;
    }
    const previous = memory.card;
    memory.card = {
      questionId: card.questionId,
      revision: card.revision,
      ...(card.artifactSha256 === undefined ? {} : { artifactSha256: card.artifactSha256 }),
      ...(card.stage === undefined ? {} : { stage: card.stage }),
      // The decided bookkeeping carries across revisions of the same question:
      // old revision keys stay decided, the new revision re-enables buttons.
      decidedKeys: previous?.questionId === card.questionId ? previous.decidedKeys : [],
    };
  }

  /** The run's decision card: one stable line whose parts are rebuilt on
   * every frame for the run (fresh object identity so Lit re-renders).
   * Keeps the live row fields: the worker-dispatch queue detail shows while
   * the run waits for a worker, and an unconfirmed decision retry renders on
   * the card. After a reload the durable chat's card line (restored parts
   * carry the stale marker) is adopted instead of adding a second live card
   * line. */
  private updatePipelineCardLine(pending: PendingSessionStart, runId: string): void {
    const memory = this.pipelineRuns.get(runId);
    const card = pipelineCardOf(memory);
    const closeStatus = memory?.lifecycle === "finished" ? memory.closeStatus ?? "unknown" : undefined;
    const queue = memory?.lifecycle === "started" && (memory.phase === "WAITING_FOR_WORKER" || memory.phase === "QUEUED") ? memory.detail : undefined;
    const part: ChatPart = {
      type: "pipelineCard", runId, phase: memory?.phase ?? "",
      ...(closeStatus === undefined ? {} : { closeStatus }), ...(card === undefined ? {} : { card }),
      ...(queue === undefined ? {} : { detail: queue }),
      ...(pending.pipelineUnconfirmedDecision === undefined ? {} : { retry: pending.pipelineUnconfirmedDecision }),
    };
    let line = pending.pipelineCard
      ?? [...(pending.pipelineLines ?? [])].reverse().find((row) => row.parts[0]?.type === "pipelineCard" && row.parts[0].stale === true);
    if (line !== undefined && pending.pipelineLines?.includes(line) === true) {
      line.parts = [part];
    } else {
      const fresh: ChatLine = { role: "system", parts: [part] };
      pending.pipelineCard = fresh;
      this.appendPipelineLines(pending, [fresh]);
      line = fresh;
    }
    pending.pipelineCard = line;
    if (this.getState().selectedSession?.id === pending.tempId) this.setState({ messages: [...this.getState().messages] });
  }

  private async flushQueuedPendingSends(session: SessionInfo, machineId: string, queuedSends: readonly QueuedPendingSessionSend[], errorOwner: SessionBrowserErrorOwner): Promise<void> {
    for (const queued of queuedSends) {
      const delivered = await this.deliverQueuedPendingSend(session, machineId, queued, errorOwner);
      if (!delivered) return;
      this.dropNextQueuedSessionMessage(session.id);
    }
  }

  private async deliverQueuedPendingSend(session: SessionInfo, machineId: string, queued: QueuedPendingSessionSend, errorOwner: SessionBrowserErrorOwner): Promise<boolean> {
    if (queued.type === "prompt") return this.deliverPromptToSession(session, queued.text, queued.streamingBehavior, queued.attachments, queued.delivery, queued.folder, machineId, { markSending: true }, errorOwner);
    if (queued.type === "shell") return this.deliverShellToSession(session, queued.text, machineId, { optimisticLine: true }, errorOwner);
    return this.deliverCommandToSession(session, queued.text, machineId, { applyResult: true }, errorOwner);
  }

  private async deliverPromptToSession(session: SessionInfo, text: string, streamingBehavior: "steer" | "followUp" | undefined, attachments: PromptAttachment[] | undefined, delivery: PromptAttachmentDelivery, folder: string | undefined, machineId: string, options: { markSending: boolean }, errorOwner: SessionBrowserErrorOwner): Promise<boolean> {
    const hasAttachments = attachments !== undefined && attachments.length > 0;
    if (options.markSending) this.markSendingPrompt(session.id, true);
    try {
      if (hasAttachments && delivery === "folder") {
        // The composer passes the workspace-effective folder it displayed, so
        // the save destination matches the label for every workspace of the
        // project; the server only re-resolves config when folder is omitted.
        const saved = await this.api.saveAttachments(session, attachments, machineId, folder);
        const references = saved.map((file) => fileCompletionInsertText(file.path, false)).join(" ");
        const body = text === "" ? references : `${text}\n\n${references}`;
        await this.api.prompt(session, body, streamingBehavior, machineId);
      } else {
        await this.api.prompt(session, text, streamingBehavior, machineId, attachments);
      }
      this.markCachedNewSessionPersisted(session);
      return true;
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return false;
    } finally {
      if (options.markSending) this.markSendingPrompt(session.id, false);
    }
  }

  private async deliverShellToSession(session: SessionInfo, text: string, machineId: string, options: { optimisticLine: boolean }, errorOwner: SessionBrowserErrorOwner): Promise<boolean> {
    if (options.optimisticLine && this.getState().selectedSession?.id === session.id) {
      this.setState({ messages: [...this.getState().messages, textMessage("user", text)] });
    }
    try {
      await this.api.shell(session, text, machineId);
      this.markCachedNewSessionPersisted(session);
      return true;
    } catch (error) {
      if (this.getState().selectedSession?.id === session.id) this.setState({ messages: [...this.getState().messages, textMessage("system", String(error))] });
      this.reportSessionError(session, machineId, error, errorOwner);
      return false;
    }
  }

  private async deliverCommandToSession(session: SessionInfo, text: string, machineId: string, options: { applyResult: boolean }, errorOwner: SessionBrowserErrorOwner): Promise<boolean> {
    // Commands are not inserted into the transcript optimistically: a builtin
    // command produces its own result line, and a runtime/skill command is
    // forwarded to the agent, which streams back the canonical (expanded)
    // message. Inserting the raw text here would leave a line that doesn't
    // converge with server history and disappears on reload. Surface the same
    // per-session sending indicator that send() uses for the pre-receipt window.
    const expected = this.navigationSelection();
    this.markSendingPrompt(session.id, true);
    try {
      const result = await this.api.runCommand(session, text, machineId);
      if (options.applyResult && this.isSelectedSessionIdentity(session.id, machineId)) await this.applyCommandResult(result, expected);
      else if (result.type === "select" || result.type === "tree") this.reportSessionError(session, machineId, `Queued command “${text}” needs input; open the session and run it again.`, errorOwner);
      this.markCachedNewSessionPersisted(session);
      return true;
    } catch (error) {
      if (this.getState().selectedSession?.id === session.id) this.setState({ messages: [...this.getState().messages, textMessage("system", String(error))] });
      this.reportSessionError(session, machineId, error, errorOwner);
      return false;
    } finally {
      this.markSendingPrompt(session.id, false);
    }
  }

  private dropNextQueuedSessionMessage(sessionId: string): void {
    const state = this.getState();
    const current = state.clientQueuedSessionMessages[sessionId] ?? [];
    if (current.length === 0) return;
    const remaining = current.slice(1);
    this.setState({ clientQueuedSessionMessages: remaining.length === 0 ? omitKey(state.clientQueuedSessionMessages, sessionId) : { ...state.clientQueuedSessionMessages, [sessionId]: remaining } });
  }

  async respondToCommand(requestId: string, value: string) {
    const state = this.getState();
    const session = state.selectedSession;
    if (!session) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const expected = this.navigationSelection();
    this.setState({ commandDialog: undefined });
    try {
      const result = await this.api.respondToCommand(session, requestId, value, machineId);
      if (!this.isSelectedSessionIdentity(session.id, machineId)) return;
      await this.applyCommandResult(result, expected);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  cancelCommand() {
    this.setState({ commandDialog: undefined });
  }

  async actOnMessage(entryId: string, action: "fork" | "back"): Promise<void> {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || session.archived === true || isClientPendingStartSessionInfo(session)) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    let result: CommandResult;
    try {
      result = await this.api.runCommand(session, "/tree", machineId);
      if (result.type !== "tree") throw new Error("message" in result ? result.message : "Session history is unavailable.");
      if (!result.tree.nodes.some((node) => node.id === entryId)) throw new Error("This message is no longer available in session history.");
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      throw error;
    }
    if (!this.isSelectedSessionIdentity(session.id, machineId)) return;
    if (action === "fork") await this.forkSessionTree(entryId, result.tree);
    else await this.navigateSessionTree(entryId, { mode: "none" }, result.tree);
  }

  async navigateTree(targetId: string, summary: SessionTreeSummaryChoice): Promise<SessionTreeNavigateResult> {
    return this.navigateSessionTree(targetId, summary, this.getState().treeDialog);
  }

  private async navigateSessionTree(targetId: string, summary: SessionTreeSummaryChoice, tree: SessionTreeSnapshot | undefined): Promise<SessionTreeNavigateResult> {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || tree === undefined || session.archived === true || isClientPendingStartSessionInfo(session)) {
      throw new Error("The session tree navigator is no longer available");
    }

    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const cacheKey = machineSessionKey(machineId, session.id);
    let result: SessionTreeNavigateResult;
    try {
      result = await this.api.navigateTree(session, { targetId, expectedLeafId: tree.activeLeafId, summary }, machineId);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      throw error;
    }

    if (result.cancelled) return result;

    const editorText = result.editorText ?? "";
    saveDraft(cacheKey, editorText);
    this.transcripts.discard(cacheKey);

    // A user can reselect the same session while the request is in flight. Its
    // sequence changes, but the server mutation still belongs to the selected
    // identity and requires a fresh authoritative branch read.
    if (!this.isSelectedSessionIdentity(session.id, machineId)) return result;
    this.clearPendingUpdates();
    let authoritativeRefreshFailure: { error: unknown } | undefined;
    try {
      await this.selectSession(session, { updateUrl: false, preserveTreeDialog: true, propagateRefreshError: true });
    } catch (error) {
      authoritativeRefreshFailure = { error };
    }
    if (!this.isSelectedSessionIdentity(session.id, machineId)) return result;

    try {
      await this.replacePromptEditorText?.({ machineId, sessionId: session.id, text: editorText });
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      throw error;
    }
    if (authoritativeRefreshFailure !== undefined) {
      this.reportSessionError(session, machineId, authoritativeRefreshFailure.error, errorOwner);
      throw authoritativeRefreshFailure.error;
    }
    if (this.isSelectedSessionIdentity(session.id, machineId) && this.getState().treeDialog === tree) this.setState({ treeDialog: undefined });
    return result;
  }

  async forkFromTree(entryId: string): Promise<SessionTreeForkResult> {
    return this.forkSessionTree(entryId, this.getState().treeDialog);
  }

  private async forkSessionTree(entryId: string, tree: SessionTreeSnapshot | undefined): Promise<SessionTreeForkResult> {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || tree === undefined || session.archived === true || isClientPendingStartSessionInfo(session)) {
      throw new Error("The session tree navigator is no longer available");
    }

    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const expected = this.navigationSelection();
    const originalCacheKey = machineSessionKey(machineId, session.id);
    let result: SessionTreeForkResult;
    try {
      result = await this.api.forkTree(session, { entryId, expectedLeafId: tree.activeLeafId }, machineId);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      throw error;
    }

    if (result.cancelled) return result;

    const forked = result.session;
    // The draft belongs to the forked session file; the original keeps its own.
    if (result.promptDraft !== undefined) saveDraft(machineSessionKey(machineId, forked.id), result.promptDraft);
    // The daemon replaced the runtime behind the original session identity with
    // the fork while the request was in flight, so any cached projection of the
    // original transcript is suspect; drop it so a later reselection reads the
    // untouched original file authoritatively.
    this.transcripts.discard(originalCacheKey);

    // The fork happened regardless, but the list/selection update belongs to
    // whoever owns the selection now; a changed selection may already reflect it.
    if (!this.isSelectedSessionIdentity(session.id, machineId)) return result;
    const sessions = [forked, ...this.getState().sessions.filter((candidate) => candidate.id !== forked.id)];
    this.setState({ sessions });
    if (this.navigateToSession !== undefined) {
      const navigated = await this.navigateToSession(forked, { expected });
      if (navigated && this.isSelectedSessionIdentity(forked.id, machineId) && this.getState().treeDialog === tree) this.setState({ treeDialog: undefined });
    } else {
      this.setState({ treeDialog: undefined });
      await this.selectSession(forked);
    }
    return result;
  }

  async abortTreeNavigation(): Promise<void> {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || state.treeDialog === undefined || isClientPendingStartSessionInfo(session)) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      await this.api.abort(session, machineId);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      throw error;
    }
  }

  closeTreeDialog(): void {
    this.setState({ treeDialog: undefined });
  }

  applySessionStatus(status: SessionStatus): void {
    this.applyStatus(status);
  }

  async archiveSession(session = this.getState().selectedSession) {
    if (!session) return;
    const status = this.statusForSession(session);
    if (isTransientNewSessionInfo(session, status)) {
      await this.deleteCachedNewSession(session);
      return;
    }
    if (!isArchivableSessionInfo(session, status)) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      await this.api.archive(session, machineId);
      const state = this.getState();
      const sessions = markSessionArchived(state.sessions, session.id, new Date().toISOString());
      const selectionChange = selectionAfterArchivingSession(sessions, state.selectedSession?.id, session.id);
      this.setState({ sessions });
      const expected = this.navigationSelection();

      if (selectionChange.type === "select") await this.selectSessionAfterNavigation(selectionChange.session, expected);
      else if (selectionChange.type === "clear") await this.clearSessionAfterNavigation(expected);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async archiveSessionWithDescendants(session = this.getState().selectedSession) {
    if (session === undefined || !isArchivableSessionInfo(session, this.statusForSession(session))) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      const response = await this.api.archiveWithDescendants(session, machineId);
      const archivedIds = response.sessionIds !== undefined && response.sessionIds.length > 0 ? response.sessionIds : [session.id];
      const state = this.getState();
      const sessions = markSessionsArchived(state.sessions, archivedIds, new Date().toISOString());
      const selectionChange = selectionAfterArchivingSessions(sessions, state.selectedSession?.id, archivedIds);
      this.setState({ sessions });
      const expected = this.navigationSelection();

      if (selectionChange.type === "select") await this.selectSessionAfterNavigation(selectionChange.session, expected);
      else if (selectionChange.type === "clear") await this.clearSessionAfterNavigation(expected);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async archiveSessions(sessions: readonly SessionInfo[]): Promise<void> {
    const candidates = uniqueSessionsById(sessions).filter((session) => isArchivableSessionInfo(session, this.statusForSession(session)));
    if (candidates.length === 0) return;
    const fallbackSession = candidates[0];
    if (fallbackSession === undefined) return;
    const machineId = selectedMachineId(this.getState());
    const originWorkspace = this.getState().selectedWorkspace;
    const errorOwner = this.captureSessionErrorOwner(fallbackSession, originWorkspace);

    try {
      const { succeededIds: archivedIds, failures, generatedAt } = await this.archiveSessionBatch(candidates, machineId);
      if (archivedIds.length > 0) {
        const state = this.getState();
        const nextSessions = markSessionsArchived(state.sessions, archivedIds, generatedAt ?? new Date().toISOString());
        const selectionChange = selectionAfterArchivingSessions(nextSessions, state.selectedSession?.id, archivedIds);
        this.setState({ sessions: nextSessions });
        const expected = this.navigationSelection();

        if (selectionChange.type === "select") await this.selectSessionAfterNavigation(selectionChange.session, expected);
        else if (selectionChange.type === "clear") await this.clearSessionAfterNavigation(expected);
      }
      this.applyBulkSessionFailures("Archive", failures, machineId, originWorkspace, fallbackSession, errorOwner);
    } catch (error) {
      this.reportWorkspaceOrSessionError(originWorkspace, fallbackSession, machineId, `Archive failed: ${errorMessage(error)}`, errorOwner);
    }
  }

  async deleteArchivedSessions(sessions: readonly SessionInfo[]): Promise<void> {
    const candidates = uniqueSessionsById(sessions).filter((session) => session.archived === true);
    if (candidates.length === 0) return;
    const fallbackSession = candidates[0];
    if (fallbackSession === undefined) return;

    const machineId = selectedMachineId(this.getState());
    const originWorkspace = this.getState().selectedWorkspace;
    const errorOwner = this.captureSessionErrorOwner(fallbackSession, originWorkspace);
    try {
      const { succeededIds: deletedIds, failures } = await this.deleteArchivedSessionBatch(candidates, machineId);
      if (deletedIds.length > 0) {
        const deletedIdSet = new Set(deletedIds);
        const state = this.getState();
        const nextSessions = state.sessions.filter((session) => !deletedIdSet.has(session.id));
        this.setState({ sessions: nextSessions });
        if (state.selectedSession !== undefined && deletedIdSet.has(state.selectedSession.id)) {
          const expected = this.navigationSelection();
          const next = nextSessions.find((session) => session.archived !== true) ?? nextSessions[0];
          if (next !== undefined) await this.selectSessionAfterNavigation(next, expected);
          else await this.clearSessionAfterNavigation(expected);
        }
      }
      this.applyBulkSessionFailures("Delete", failures, machineId, originWorkspace, fallbackSession, errorOwner);
    } catch (error) {
      this.reportWorkspaceOrSessionError(originWorkspace, fallbackSession, machineId, `Delete failed: ${errorMessage(error)}`, errorOwner);
    }
  }

  private async archiveSessionBatch(sessions: readonly SessionInfo[], machineId: string): Promise<BulkSessionMutationResult> {
    const response = await this.api.archiveMany(sessions, machineId);
    return { succeededIds: response.archivedSessionIds, failures: bulkFailureMessages(response.failures), generatedAt: response.generatedAt };
  }

  private async deleteArchivedSessionBatch(sessions: readonly SessionInfo[], machineId: string): Promise<BulkSessionMutationResult> {
    const response = await this.api.deleteArchivedMany(sessions, machineId);
    return { succeededIds: response.deletedSessionIds, failures: bulkFailureMessages(response.failures) };
  }

  async applySessionCleanupResult(result: SessionCleanupExecuteResponse, machineId = selectedMachineId(this.getState())): Promise<void> {
    if (selectedMachineId(this.getState()) !== machineId) return;
    const archivedIds = result.archivedSessionIds;
    const deletedIds = result.deletedSessionIds;
    if (archivedIds.length > 0 || deletedIds.length > 0) {
      const state = this.getState();
      const deletedIdSet = new Set(deletedIds);
      const affectedIds = [...archivedIds, ...deletedIds];
      const nextSessions = markSessionsArchived(state.sessions, archivedIds, result.generatedAt).filter((session) => !deletedIdSet.has(session.id));
      const selectedAffected = state.selectedSession !== undefined && affectedIds.includes(state.selectedSession.id);
      this.setState({
        sessions: nextSessions,
        sessionStatuses: omitKeys(state.sessionStatuses, affectedIds),
        sessionActivities: omitKeys(state.sessionActivities, affectedIds),
        ...(selectedAffected ? { status: undefined, activity: undefined, pendingAsk: undefined, pendingDialogs: [], closedDialogs: [] } : {}),
      });
      const expected = this.navigationSelection();

      if (state.selectedSession !== undefined && deletedIdSet.has(state.selectedSession.id)) {
        const next = nextSessions.find((session) => session.archived !== true) ?? nextSessions[0];
        if (next !== undefined) await this.selectSessionAfterNavigation(next, expected);
        else await this.clearSessionAfterNavigation(expected);
      } else {
        const selectionChange = selectionAfterArchivingSessions(nextSessions, state.selectedSession?.id, archivedIds);
        if (selectionChange.type === "select") await this.selectSessionAfterNavigation(selectionChange.session, expected);
        else if (selectionChange.type === "clear") await this.clearSessionAfterNavigation(expected);
      }
    }
    await this.refreshCurrentWorkspaceSessions(machineId, "cleanup");
  }

  async refreshCurrentWorkspaceSessions(machineId = selectedMachineId(this.getState()), reason: VanishRefreshReason = "unspecified"): Promise<void> {
    const workspace = this.getState().selectedWorkspace;
    if (workspace === undefined) return;
    try {
      const fetchedSessions = await this.api.sessions(workspace.path, machineId);
      // The merge below rewrites the cached-new-session storage, so it must run
      // only when its result will actually be applied: dropping storage entries
      // and then discarding the fetched list would lose not-yet-persisted
      // sessions once the stale catalog snapshot is reused without a refetch.
      if (selectedMachineId(this.getState()) !== machineId || this.getState().selectedWorkspace?.id !== workspace.id) return;
      // A parked created-announcement can outlive the create that justified it
      // (a duplicate announcement may land after that create resolved). The
      // parked entry is stripped from every refresh below, so stripping the
      // SELECTED session here is the vanish: selection yanked from the open
      // composer while the user watches. Keep the selected session visible;
      // genuine server-side deletes still move selection, because they omit
      // the session from fetchedSessions entirely.
      const selectedSessionId = this.getState().selectedSession?.id;
      const listedSessions = mergeCachedNewSessions(workspace.path, fetchedSessions, machineId)
        .filter((session) => !this.isSuppressedCreatedSession(session, machineId) || session.id === selectedSessionId);
      const sessions = this.mergePendingStartSessions(workspace.path, listedSessions, machineId);
      this.registerRestoredPipelineStarts(sessions, workspace, machineId);
      const selectedSession = this.getState().selectedSession;
      this.setState({
        sessions,
        // Fresh server truth supersedes the catalog snapshot (see workspaceController.selectWorkspace).
        sessionsByWorkspacePath: { ...this.getState().sessionsByWorkspacePath, [workspace.path]: fetchedSessions },
      });
      const expected = this.navigationSelection();
      if (selectedSession === undefined) return;
      const refreshedSelected = sessions.find((session) => session.id === selectedSession.id);
      if (refreshedSelected !== undefined) {
        if (refreshedSelected !== selectedSession) this.setState({ selectedSession: refreshedSelected });
        return;
      }
      // The refresh came back without the session the user is looking at. This
      // branch IS the vanish: selection moves to another chat (or clears) right
      // under the composer. selInFetched separates the two culprits — false
      // means the server listing omitted the session; true means a client-side
      // merge (lifelines, suppressed created, pending starts) dropped it.
      const selInFetched = fetchedSessions.some((session) => session.id === selectedSession.id);
      const next = sessions.find((session) => session.archived !== true) ?? sessions[0];
      vanishDiag("vanish-candidate", {
        reason,
        machineId,
        workspace: workspace.path,
        fetched: fetchedSessions.length,
        listed: sessions.length,
        selInFetched,
        selectedId: selectedSession.id,
        selectedName: selectedSession.name,
        selectedPersisted: selectedSession.persisted,
        selectedMessages: selectedSession.messageCount,
        lifelines: sessions.filter((session) => isCachedNewSessionInfo(session)).length,
        nextId: next?.id,
      });
      if (next !== undefined) await this.selectSessionAfterNavigation(next, expected);
      else await this.clearSessionAfterNavigation(expected);
    } catch (error) {
      this.reportWorkspaceError(workspace, machineId, error);
    }
  }

  async deleteCachedNewSession(session = this.getState().selectedSession) {
    if (session === undefined || !isTransientNewSessionInfo(session, this.statusForSession(session))) return;
    const pendingStart = isClientPendingStartSessionInfo(session) ? this.pendingSessionStarts.get(session.id) : undefined;
    if (pendingStart !== undefined) {
      pendingStart.discarded = true;
      pendingStart.queuedSends = [];
      if (pendingStart.pipelineRunId !== undefined) this.pipelineRowsByRunId.delete(pendingStart.pipelineRunId);
    }
    else {
      void this.api.stop(session, selectedMachineId(this.getState())).catch(() => {
        // Best-effort cleanup for transient sessions that may not exist server-side anymore.
      });
    }
    forgetCachedNewSession(session.id, selectedMachineId(this.getState()));
    forgetPipelineRunRow(pendingStart?.pipelineRunId ?? session.id);
    clearDraft(this.sessionCacheKey(session.id));
    clearStagedAttachments(this.sessionCacheKey(session.id));
    const state = this.getState();
    const sessions = state.sessions.filter((candidate) => candidate.id !== session.id);
    this.setState({
      sessions,
      sessionStatuses: omitKey(state.sessionStatuses, session.id),
      sessionActivities: omitSessionActivity(state.sessionActivities, session.id),
      sendingPrompts: omitKey(state.sendingPrompts, session.id),
      clientQueuedSessionMessages: omitKey(state.clientQueuedSessionMessages, session.id),
    });
    const expected = this.navigationSelection();
    if (this.getState().selectedSession?.id !== session.id) return;
    const next = sessions.find((candidate) => candidate.archived !== true) ?? sessions[0];
    if (next !== undefined) await this.selectSessionAfterNavigation(next, expected);
    else await this.clearSessionAfterNavigation(expected);
  }

  async restoreSession(session = this.getState().selectedSession) {
    if (!session) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    const selectionSeq = this.selectionSeq;
    const navigation = this.beginNavigationOperation?.(SESSION_RESTORE_SCOPE);
    try {
      await this.api.restore(session, machineId);
    } catch (error) {
      // The restore result must not mutate stale selection state, but its
      // scoped failure remains attributable to the originating session.
      this.reportSessionError(session, machineId, error, errorOwner);
      return;
    }

    // Restore changes session metadata, not the route surface. A view/tool
    // change must therefore not strand the selected session merely because a
    // route-navigation callback would reject its older surface expectation.
    if (!this.isCurrentRestoreOperation(machineId, selectionSeq, navigation)) return;
    const restored = { ...session };
    delete restored.archived;
    delete restored.archivedAt;
    const wasSelected = this.getState().selectedSession?.id === restored.id;
    this.replaceSession(restored);
    if (wasSelected) {
      await this.selectSession(restored, {
        updateUrl: false,
        ...(navigation === undefined ? {} : { navigation }),
      });
    }
  }

  async reloadSession(session = this.getState().selectedSession) {
    if (session === undefined || !isArchivableSessionInfo(session, this.statusForSession(session))) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      await this.api.reloadSession(session, machineId);
      this.transcripts.discard(this.sessionCacheKey(session.id));
      if (this.getState().selectedSession?.id === session.id) {
        await this.selectSession(session, { updateUrl: false });
      }
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async detachParent(session = this.getState().selectedSession) {
    if (session?.parentSessionPath === undefined) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      await this.api.detachParent(session, machineId);
      const detached = { ...session };
      delete detached.parentSessionPath;
      this.replaceSession(detached);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async listModels() {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return [];
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return (await this.api.models(session, machineId)).models;
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return [];
    }
  }

  async listModelCatalog() {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return [];
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return (await this.api.modelCatalog(session, machineId)).models;
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return [];
    }
  }

  /**
   * Toggle one model's membership in pi's enabled-models scope. Returns the
   * updated catalog on success and `undefined` on failure, so the caller can
   * leave (or revert) the row's control when the edit did not apply.
   */
  async setModelEnabled(provider: string, modelId: string, enabled: boolean): Promise<SessionModelCatalogEntry[] | undefined> {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return undefined;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return (await this.api.setModelEnabled(session, provider, modelId, enabled, machineId)).models;
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return undefined;
    }
  }

  /** Atomically switch between an unrestricted catalog and the current model alone. */
  async setModelScope(mode: SessionModelScopeMode): Promise<SessionModelCatalogEntry[] | undefined> {
    const state = this.getState();
    const session = state.selectedSession;
    if (!session || session.archived === true) return undefined;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return (await this.api.setModelScope(session, mode, machineId)).models;
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return undefined;
    }
  }

  async getSessionDefaults() {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return undefined;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return await this.api.getSessionDefaults(session, machineId);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return undefined;
    }
  }

  async setSessionDefaults(defaults: Parameters<typeof defaultApi.setSessionDefaults>[1]) {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return undefined;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return await this.api.setSessionDefaults(session, defaults, machineId);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return undefined;
    }
  }

  async setModel(provider: string, modelId: string) {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      this.applyStatus(await this.api.setModel(session, provider, modelId, machineId));
      await this.refreshAvailableThinkingLevels();
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async cycleModel(direction: "forward" | "backward") {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      this.applyStatus(await this.api.cycleModel(session, direction, machineId));
      await this.refreshAvailableThinkingLevels();
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async listThinkingLevels() {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return [];
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      return (await this.api.thinkingLevels(session, machineId)).levels;
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
      return [];
    }
  }

  /** Refresh the available thinking levels for the selected session's model. */
  async refreshAvailableThinkingLevels() {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) {
      if (this.getState().availableThinkingLevels.length > 0) this.setState({ availableThinkingLevels: [] });
      return;
    }
    const levels = await this.listThinkingLevels();
    if (this.getState().selectedSession?.id !== session.id) return;
    this.setState({ availableThinkingLevels: levels });
  }

  async setThinkingLevel(level: string) {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      this.applyStatus(await this.api.setThinkingLevel(session, level, machineId));
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async cycleThinkingLevel() {
    const session = this.getState().selectedSession;
    if (!session || session.archived === true) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      this.applyStatus(await this.api.cycleThinkingLevel(session, machineId));
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async clearServerQueue() {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || session.archived === true || isClientPendingStartSessionInfo(session)) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const selectionSeq = this.selectionSeq;
    try {
      const status = await this.api.clearQueue(session, machineId);
      if (this.isCurrentSessionSelection(session.id, machineId, selectionSeq)) this.applyStatus(status);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async dismissWarning(dismissId: string) {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || isClientPendingStartSessionInfo(session)) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const selectionSeq = this.selectionSeq;
    try {
      const status = await this.api.dismissWarning(session, dismissId, machineId);
      if (this.isCurrentSessionSelection(session.id, machineId, selectionSeq)) this.applyStatus(status);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  /** Send the answers the user entered for the session's open ask. */
  submitAsk(askId: string, submission: AskUserSubmission): Promise<void> {
    return this.closeOpenAsk(askId, (session, machineId) => this.api.submitAsk(session, askId, submission, machineId));
  }

  /** Close the session's open ask without answering it. */
  cancelAsk(askId: string): Promise<void> {
    return this.closeOpenAsk(askId, (session, machineId) => this.api.cancelAsk(session, askId, machineId));
  }

  /** Send the value the user gave for one of the session's open extension dialogs. */
  answerDialog(dialogId: string, value: ExtensionDialogAnswer): Promise<void> {
    return this.closeOpenDialog(dialogId, (session, machineId) => this.api.answerDialog(session, dialogId, value, machineId));
  }

  /** Close one of the session's open extension dialogs without answering it. */
  cancelDialog(dialogId: string): Promise<void> {
    return this.closeOpenDialog(dialogId, (session, machineId) => this.api.cancelDialog(session, dialogId, machineId));
  }

  private async closeOpenDialog(dialogId: string, close: (session: SessionInfo, machineId: string) => Promise<ExtensionDialogCloseResponse>): Promise<void> {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || session.archived === true) return;
    if (isClientPendingStartSessionInfo(session)) {
      await this.closePendingStartDialog(session, dialogId, close);
      return;
    }
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const selectionSeq = this.selectionSeq;
    const original = state.pendingDialogs.find(dialog => dialog.dialogId === dialogId);
    try {
      const response = await close(session, machineId);
      const outcome = response.outcome;
      if (original && outcome?.dialogId === dialogId) {
        this.recordClosedDialog({ dialog: original, reason: outcome.reason, ...(outcome.answer === undefined ? {} : { answer: outcome.answer }) }, session.id, machineId);
      }
      if (!this.isCurrentSessionSelection(session.id, machineId, selectionSeq)) return;
      this.applyStatus(response.sessionStatus);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  /**
   * Answer or cancel a `session_start` dialog from the startup view. The row
   * is still the pending start, but the dialog belongs to the constructing
   * backend session the startup events named, so the close goes out under the
   * real id — the only route the daemon can serve before readiness.
   */
  private async closePendingStartDialog(session: ClientPendingStartSessionInfo, dialogId: string, close: (session: SessionInfo, machineId: string) => Promise<ExtensionDialogCloseResponse>): Promise<void> {
    const pending = this.pendingSessionStarts.get(session.id);
    const backendSessionId = pending?.backendSessionId;
    // Without the real id there is no route to answer through — and no way a
    // dialog card could be on screen yet either.
    if (pending === undefined || backendSessionId === undefined) return;
    const errorOwner = this.captureSessionErrorOwner(session, pending.originWorkspace);
    const selectionSeq = this.selectionSeq;
    try {
      const response = await close({ ...session, id: backendSessionId }, pending.machineId);
      if (selectionSeq !== this.selectionSeq || this.getState().selectedSession?.id !== session.id) return;
      // Same outcome-first ordering as the ready-session path: the card shows
      // what the user gave, and the daemon's dialog.closed frame then finds
      // the dialog already closed here and stays a no-op.
      const outcome: ExtensionDialogOutcome | undefined = response.outcome;
      if (outcome !== undefined) {
        const dialog = this.getState().pendingDialogs.find((candidate) => candidate.dialogId === outcome.dialogId);
        if (dialog !== undefined) this.recordClosedDialog({ dialog, reason: outcome.reason, ...(outcome.answer === undefined ? {} : { answer: outcome.answer }) });
      }
      this.applyPendingStartStatus(pending, response.sessionStatus);
    } catch (error) {
      this.reportSessionError(session, pending.machineId, error, errorOwner);
    }
  }

  private async closeOpenAsk(askId: string, close: (session: SessionInfo, machineId: string) => Promise<AskUserCloseResponse>): Promise<void> {
    const state = this.getState();
    const session = state.selectedSession;
    if (session === undefined || session.archived === true || isClientPendingStartSessionInfo(session)) return;
    const machineId = selectedMachineId(state);
    const errorOwner = this.captureSessionErrorOwner(session);
    const selectionSeq = this.selectionSeq;
    try {
      const response = await close(session, machineId);
      // The ask is gone either way: this call closed it, or it was already
      // closed elsewhere. Its draft has nothing left to protect, and the answers
      // now live in the daemon-owned outcome.
      clearAskDraft(machineSessionKey(machineId, session.id), askId);
      // Both outcomes carry the recomputed status, so no follow-up status
      // request is needed to learn what the session's open ask is now.
      if (this.isCurrentSessionSelection(session.id, machineId, selectionSeq)) this.applyStatus(response.sessionStatus);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  async stopActiveWork() {
    const session = this.getState().selectedSession;
    if (!session) return;
    const machineId = selectedMachineId(this.getState());
    const errorOwner = this.captureSessionErrorOwner(session);
    try {
      await this.api.abort(session, machineId);
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  /**
   * Refresh the selected session's transcript, status, and in-flight partial.
   * `options.silent` marks a best-effort background trigger (the poll timer):
   * a failure is logged instead of churning the global error state every tick.
   * User- and selection-triggered refreshes keep reporting errors.
   */
  refreshSelectedSession(sessionId = this.getState().selectedSession?.id, options?: { silent?: boolean }): Promise<void> {
    const session = this.getState().selectedSession;
    if (sessionId === undefined || session?.id !== sessionId || session.archived === true || isClientPendingStartSessionInfo(session)) return Promise.resolve();
    const machineId = selectedMachineId(this.getState());
    const target: SelectedSessionRefreshTarget = {
      session,
      machineId,
      selectionSeq: this.selectionSeq,
      errorOwner: this.captureSessionErrorOwner(session),
    };
    return this.requestSelectedSessionRefresh(target).catch((error: unknown) => {
      if (options?.silent === true) {
        console.warn("Selected session background refresh failed", error);
        return;
      }
      this.reportSessionError(target.session, target.machineId, error, target.errorOwner);
    });
  }

  private bufferRefreshEvents(target: SelectedSessionRefreshTarget): SelectedSessionRefreshBuffer {
    if (this.refreshEventBuffer !== undefined && this.isCurrentRefreshTarget(this.refreshEventBuffer.target)) return this.refreshEventBuffer;
    this.flushPendingUpdates();
    const buffer: SelectedSessionRefreshBuffer = { target, events: [], pendingDialogs: this.getState().pendingDialogs };
    this.refreshEventBuffer = buffer;
    return buffer;
  }

  private requestSelectedSessionRefresh(target: SelectedSessionRefreshTarget): Promise<void> {
    if (!this.isCurrentRefreshTarget(target)) return Promise.resolve();
    const key = machineSessionKey(target.machineId, target.session.id);
    // Start buffering synchronously, including the coordinator's queued phase.
    this.bufferRefreshEvents(target);
    // The notification controller coalesces its own refreshes. Keep that work
    // outside the transcript coordinator so a slow inbox never blocks replay
    // or a subsequent snapshot, while callers still await both results.
    const notificationsRefresh = Promise.resolve().then(() => {
      if (!this.isCurrentRefreshTarget(target)) return;
      return this.notifications?.refreshSelectedSession(target.session, target.machineId);
    });
    notificationsRefresh.catch(() => undefined);
    const transcriptRefresh = this.selectedSessionRefreshes.request(key, async () => {
      if (!this.isCurrentRefreshTarget(target)) return;
      const buffer = this.bufferRefreshEvents(target);
      try {
        const snapshot = await this.api.transcriptSnapshot(target.session, { limit: MESSAGE_PAGE_SIZE }, target.machineId);
        if (!this.isCurrentRefreshTarget(target)) return;
        const { page, status } = snapshot;
        this.preserveBufferedDialogOutcomes(buffer, snapshot.seq);
        if (!this.isUnchangedSelectedRefresh(target, key, page, status, snapshot)) {
          // History, partial, and watermark describe the same daemon boundary.
          // Replay only events newer than it; never overwrite an already-applied
          // live event with a response that was captured before that event.
          const history = this.transcripts.mergeHistory(key, page);
          const messages = this.transcripts.seedStreamingPartial(history.messages, snapshot.partial);
          this.streamWatermark = { sessionId: target.session.id, seq: snapshot.seq };
          this.setState({
            ...history,
            messages,
            status,
            activity: this.getState().sessionActivities[target.session.id],
          });
          this.applyStatus(status);
          this.lastAppliedSelectedRefresh = { selectionSeq: target.selectionSeq, partialJson: selectedRefreshPartialJson(snapshot) };
        }
      } finally {
        if (this.refreshEventBuffer === buffer) this.refreshEventBuffer = undefined;
        // A failed fetch leaves the previous baseline/watermark intact. Replay
        // its events there too, so failure never strands or loses live output.
        // A retired selection must not replay into the newly selected session.
        if (this.isCurrentRefreshTarget(target)) {
          for (const event of buffer.events) this.applyEvent(event);
        }
      }
    });
    return transcriptRefresh.then(() => notificationsRefresh);
  }

  private preserveBufferedDialogOutcomes(buffer: SelectedSessionRefreshBuffer, seq: number): void {
    // Status snapshots contain open dialogs, not their transient outcome cards.
    // Retain closes that replay will drop, using the pre-refresh dialog payloads
    // even if a global status has already removed them from the open list.
    const dialogs = new Map(buffer.pendingDialogs.map((dialog) => [dialog.dialogId, dialog]));
    for (const event of buffer.events) {
      if (event.seq === undefined || event.seq > seq || this.isStreamEventBelowWatermark(event)) continue;
      if (event.type === "dialog.opened") dialogs.set(event.dialog.dialogId, event.dialog);
      if (event.type === "dialog.closed") {
        const dialog = dialogs.get(event.dialogId);
        if (dialog !== undefined) this.recordClosedDialog({ dialog, reason: event.reason, ...(event.answer === undefined ? {} : { answer: event.answer }) });
        dialogs.delete(event.dialogId);
      }
    }
  }

  /**
   * A selected-session refresh is redundant when everything it would apply is
   * already held: the page is exactly the cached history tail, the status
   * matches the applied status, and the in-flight partial is unchanged since
   * the last applied refresh of this selection. The stream watermark is
   * deliberately not advanced on a skip: the gate says nothing about frames
   * outside page/status/partial (e.g. activity), so those events must remain
   * applicable, never droppable as "already reflected".
   */
  private isUnchangedSelectedRefresh(target: SelectedSessionRefreshTarget, key: string, page: MessagePage, status: SessionStatus, streamSnapshot: SessionStreamSnapshot): boolean {
    const last = this.lastAppliedSelectedRefresh;
    if (last?.selectionSeq !== target.selectionSeq) return false;
    // A restarted daemon starts a new sequence even if its history is identical.
    if (streamSnapshot.seq < (this.streamWatermark?.seq ?? 0)) return false;
    if (selectedRefreshPartialJson(streamSnapshot) !== last.partialJson) return false;
    if (!isHistoryTailSlice(this.transcripts.rawHistoryPage(key), page)) return false;
    if (JSON.stringify(status) !== JSON.stringify(this.getState().status)) return false;
    // applyStatus has one effect even for identical input: it clears a stale
    // active activity. A tick that would clear is not redundant.
    return this.getState().sessionActivities[status.sessionId]?.phase !== "active" || isSessionActive(status);
  }

  private isCurrentRefreshTarget(target: SelectedSessionRefreshTarget): boolean {
    return this.isCurrentSessionSelection(target.session.id, target.machineId, target.selectionSeq)
      && navigationIsCurrent(target.navigation);
  }

  private isCurrentSessionSelection(sessionId: string, machineId: string, selectionSeq: number): boolean {
    return selectionSeq === this.selectionSeq && this.isSelectedSessionIdentity(sessionId, machineId);
  }

  private isCurrentRestoreOperation(machineId: string, selectionSeq: number, navigation?: NavigationFreshness): boolean {
    return selectionSeq === this.selectionSeq
      && selectedMachineId(this.getState()) === machineId
      && navigationIsCurrent(navigation);
  }

  private isSelectedSessionIdentity(sessionId: string, machineId: string): boolean {
    if (this.disposed) return false;
    const state = this.getState();
    const selected = state.selectedSession;
    return selectedMachineId(state) === machineId
      && selected?.id === sessionId
      && selected.archived !== true
      && !isClientPendingStartSessionInfo(selected);
  }

  private reportSessionError(session: SessionInfo, machineId: string, error: unknown, errorOwner: SessionBrowserErrorOwner = { cwd: session.cwd }): void {
    // The owner is captured before the operation awaits. Falling back to the
    // session's immutable cwd is safe; deriving workspace metadata here would
    // let a later selection misattribute the failure.
    this.browserErrors.report(sessionBrowserErrorScope(machineId, session.id, errorOwner), String(error));
  }

  private captureSessionErrorOwner(session: SessionInfo, workspace = this.workspaceForSessionError(session)): SessionBrowserErrorOwner {
    return {
      cwd: session.cwd,
      ...(workspace === undefined ? {} : { projectId: workspace.projectId, workspaceId: workspace.id }),
    };
  }

  private workspaceForSessionError(session: SessionInfo): Workspace | undefined {
    const state = this.getState();
    const candidates = [
      state.selectedWorkspace,
      ...state.workspaces,
      ...Object.values(state.workspacesByProjectId).flat(),
    ];
    return candidates.find((workspace): workspace is Workspace => workspace?.path === session.cwd);
  }

  private reportWorkspaceError(workspace: Workspace, machineId: string, error: unknown): void {
    this.browserErrors.report(workspaceBrowserErrorScope(machineId, workspace.projectId, workspace.id), String(error));
  }

  private applyBulkSessionFailures(action: string, failures: readonly string[], machineId: string, workspace: Workspace | undefined, fallbackSession: SessionInfo | undefined, errorOwner: SessionBrowserErrorOwner): void {
    if (failures.length === 0) return;
    this.reportWorkspaceOrSessionError(
      workspace,
      fallbackSession,
      machineId,
      `${action} failed for ${String(failures.length)} session${failures.length === 1 ? "" : "s"}: ${failures.join("; ")}`,
      errorOwner,
    );
  }

  private reportWorkspaceOrSessionError(workspace: Workspace | undefined, session: SessionInfo | undefined, machineId: string, error: unknown, errorOwner?: SessionBrowserErrorOwner): void {
    if (workspace !== undefined) this.reportWorkspaceError(workspace, machineId, error);
    else if (session !== undefined) this.reportSessionError(session, machineId, error, errorOwner);
  }

  private sessionCacheKey(sessionId: string): string {
    return machineSessionKey(selectedMachineId(this.getState()), sessionId);
  }

  private statusForSession(session: SessionInfo | undefined): SessionStatus | undefined {
    if (session === undefined) return undefined;
    const state = this.getState();
    if (state.status?.sessionId === session.id && state.selectedSession?.id === session.id) return state.status;
    return state.sessionStatuses[session.id];
  }

  private workspaceSelectionKey(cwd: string): string {
    return `${selectedMachineId(this.getState())}:${cwd}`;
  }

  private replaceSession(session: SessionInfo) {
    const current = this.getState().selectedSession;
    this.setState({
      sessions: this.getState().sessions.map((candidate) => candidate.id === session.id ? session : candidate),
      selectedSession: current?.id === session.id ? session : current,
    });
  }

  private replaceSessionInList(session: SessionInfo): void {
    this.setState({ sessions: this.getState().sessions.map((candidate) => candidate.id === session.id ? session : candidate) });
  }

  private navigationSelection(): NavigationSelection {
    const captured = this.captureNavigation?.();
    if (captured !== undefined) return captured;
    const state = this.getState();
    const selectedSession = state.selectedSession;
    return {
      machineId: selectedMachineId(state),
      projectId: state.selectedProject?.id,
      workspaceId: state.selectedWorkspace?.id,
      sessionId: selectedSession?.id,
    };
  }

  private navigationSelectionMatchesState(expected: NavigationSelection): boolean {
    const current = this.navigationSelection();
    return current.machineId === expected.machineId
      && current.projectId === expected.projectId
      && current.workspaceId === expected.workspaceId
      && current.sessionId === expected.sessionId
      && current.tool === expected.tool
      && current.view === expected.view;
  }

  private createPendingSessionStart(workspace: Workspace, machineId: string, expectedNavigation: NavigationSelection, pendingUrlPublished: boolean): PendingSessionStart {
    // getRandomValues also works for LAN HTTP deployments (randomUUID requires HTTPS).
    const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const tempId = `creating:${token}`;
    const now = new Date().toISOString();
    const session: ClientPendingStartSessionInfo = {
      id: tempId,
      path: `pi-web://pending-session/${tempId}`,
      cwd: workspace.path,
      persisted: false,
      name: "New session",
      created: now,
      modified: now,
      messageCount: 0,
      firstMessage: "",
      clientPendingStart: true,
      machineId,
    };
    return { tempId, originWorkspace: workspace, workspaceId: workspace.id, cwd: workspace.path, machineId, expectedNavigation, pendingUrlPublished, session, queuedSends: [], discarded: false };
  }

  /** Register live pending starts for every restored pipeline run row in a
   * workspace listing, so its status / approve / revise routing works. Called
   * from every path that builds the workspace session list
   * (refreshCurrentWorkspaceSessions and workspaceController.selectWorkspace). */
  registerRestoredPipelineStarts(sessions: readonly SessionInfo[], workspace: Workspace, machineId: string): void {
    for (const session of sessions) {
      if (isRestoredPipelineRunSession(session) && !this.pendingSessionStarts.has(session.id)) {
        this.registerRestoredPipelineStart(session, workspace, machineId);
      }
    }
  }

  /** A pipeline run row restored from the server pipeline-chat catalog after
   * a reload: register the pending start that routes its status / approve /
   * revise sends against the still-running (or closed) run, and index it for
   * the event frames so the replayed memory renders into the row even if the
   * frames arrived before the listing did. */
  private registerRestoredPipelineStart(session: ClientPendingStartSessionInfo, workspace: Workspace, machineId: string): void {
    const restored = isRestoredPipelineRunSession(session) ? session : undefined;
    if (restored === undefined) return;
    const pending: PendingSessionStart = {
      tempId: session.id,
      originWorkspace: workspace,
      workspaceId: workspace.id,
      cwd: session.cwd,
      machineId,
      expectedNavigation: this.navigationSelection(),
      pendingUrlPublished: false,
      session,
      queuedSends: [],
      discarded: false,
      pipeline: true,
      pipelineLaunchAttempted: true,
      pipelineRunId: restored.pipelineRunId,
      pipelineRestored: true,
      pipelineHistoryId: restored.pipelineHistoryId,
    };
    this.pendingSessionStarts.set(session.id, pending);
    if (pending.pipelineRunId !== undefined) this.registerPipelineRunRow(pending.pipelineRunId, pending);
  }

  /** Seed a catalog-restored pipeline row's chat with the goal line; the full
   * transcript merges in via loadServerChat and the event replay rebuilds the
   * live card line on the first frame. */
  private restoreCachedChat(pending: PendingSessionStart, session: SessionInfo): void {
    pending.pipelineLines = [];
    if (session.firstMessage) {
      // The catalog knows the original goal time. Keep this seed in memory
      // until the stored row arrives, without creating a new message on reopen.
      pending.pipelineLines.unshift({ ...textMessage("user", session.firstMessage), pipelineId: "goal",
        pipelineOrder: Date.parse(session.created) * 1000, pipelineVersion: 0, meta: { timestamp: session.created } });
    }
    if (pending.pipelineSubmission && !pending.pipelineLines.some(row => row.pipelineId === "submission-pending")) {
      this.appendPipelineLines(pending, [{ ...textMessage("system", "Submission not yet confirmed. Resend this goal to retry safely."), pipelineId: "submission-pending" }]);
    }
  }

  private insertAndSelectPendingSession(session: ClientPendingStartSessionInfo, options?: { updateUrl?: boolean | undefined }): void {
    const state = this.getState();
    const pending = this.pendingSessionStarts.get(session.id);
    this.selectClientPendingStartSession(session, {
      activity: pending?.pipeline === true ? pipelineLaunchPendingActivity(session.id) : creatingPendingSessionActivity(session.id),
      sessions: [session, ...state.sessions.filter((candidate) => candidate.id !== session.id)],
      updateUrl: options?.updateUrl,
    });
  }

  private selectClientPendingStartSession(session: ClientPendingStartSessionInfo, options?: { updateUrl?: boolean | undefined; activity?: SessionActivity | undefined; sessions?: SessionInfo[] | undefined }): void {
    this.sessionSelection.rememberSession({ ...session, cwd: this.workspaceSelectionKey(session.cwd) });
    this.selectionSeq += 1;
    this.socket.close();
    this.notifications?.clearSelectedSession();
    this.streamWatermark = undefined;
    this.clearPendingUpdates();
    const state = this.getState();
    const pendingStart = this.pendingSessionStarts.get(session.id);
    const activity = options?.activity ?? state.sessionActivities[session.id] ?? (pendingStart !== undefined ? (pendingStart.pipeline === true ? pipelineLaunchPendingActivity(session.id) : creatingPendingSessionActivity(session.id, pendingStart.queuedSends.length)) : undefined);
    if (pendingStart?.pipelineRestored === true && pendingStart.pipelineLines === undefined) this.restoreCachedChat(pendingStart, session);
    const pipelineSeed = pendingStart?.pipeline === true ? pendingStart.pipelineLines ?? [] : [];
    this.setState({
      sessions: options?.sessions ?? (state.sessions.some((candidate) => candidate.id === session.id) ? state.sessions : [session, ...state.sessions]),
      selectedSession: session,
      messages: pipelineSeed,
      messagePageStart: 0,
      messagePageEnd: 0,
      messagePageTotal: 0,
      isLoadingEarlierMessages: false,
      status: undefined,
      activity,
      pendingAsk: undefined,
      pendingDialogs: [],
      closedDialogs: this.closedDialogsBySession.get(this.sessionCacheKey(session.id)) ?? [],
      availableThinkingLevels: [],
      treeDialog: undefined,
      ...(activity === undefined ? {} : { sessionActivities: { ...state.sessionActivities, [session.id]: activity } }),
      error: "",
    });
    if (pendingStart?.pipelineRunId !== undefined) {
      if (state.selectedSession?.id !== session.id) delete pendingStart.pipelineHistoryLoaded;
      this.loadServerChat(pendingStart);
      this.saveServerChat(pendingStart, []);
      // The aggregated run-event stream is already open (constructor); render
      // the replayed memory into this row now that its chat is seeded.
      this.updatePipelineCardLine(pendingStart, pendingStart.pipelineRunId);
    }
    // Re-selecting the row mid-startup re-establishes the constructing
    // session's subscription; the close above dropped it with the old selection.
    if (pendingStart?.backendSessionId !== undefined) this.connectPendingStartSocket(pendingStart);
    if (options?.updateUrl !== false) this.updateUrl();
  }

  private async resolvePendingSessionStart(tempId: string, session: SessionInfo): Promise<void> {
    const pending = this.pendingSessionStarts.get(tempId);
    if (pending === undefined) return;
    this.pendingSessionStarts.delete(tempId);
    const queuedSends = pending.queuedSends.splice(0);
    const releasedCreatedSessions = this.takeSuppressedCreatedSessionsFor(pending.cwd, pending.machineId, session.id);
    if (pending.discarded) {
      clearDraft(machineSessionKey(pending.machineId, tempId));
      clearStagedAttachments(machineSessionKey(pending.machineId, tempId));
      this.setState({ clientQueuedSessionMessages: omitKey(this.getState().clientQueuedSessionMessages, tempId) });
      this.applyReleasedCreatedSessions(releasedCreatedSessions, pending.machineId);
      void this.api.stop(session, pending.machineId).catch(() => {
        // Best-effort cleanup for a backend session whose temporary UI row was discarded before creation finished.
      });
      return;
    }

    // The client authored this session empty moments ago, so it wins over the
    // server's placeholder count (the engine may pre-allocate the transcript
    // path and report messageCount != 0); the server listing consumes the
    // entry once the session truly exists on disk.
    rememberCachedNewSession({ ...session, messageCount: 0 }, pending.machineId);
    // The temp row's storage entry is superseded by the real session's.
    forgetCachedNewSession(tempId, pending.machineId);
    moveDraft(machineSessionKey(pending.machineId, tempId), machineSessionKey(pending.machineId, session.id));
    moveStagedAttachments(machineSessionKey(pending.machineId, tempId), machineSessionKey(pending.machineId, session.id));
    const cachedSession = markCachedNewSessionInfo(session, pending.machineId);
    const errorOwner = this.captureSessionErrorOwner(session, pending.originWorkspace);
    if (!this.isCurrentPendingStart(pending)) {
      this.setState({ clientQueuedSessionMessages: omitKey(this.getState().clientQueuedSessionMessages, tempId) });
      // The user navigated away mid-create, so the live-view guard inside
      // applyReleasedCreatedSessions will skip these chats; the call still
      // writes the retained workspace's loaded per-workspace cache.
      this.applyReleasedCreatedSessions(releasedCreatedSessions, pending.machineId);
      await this.flushQueuedPendingSends(cachedSession, pending.machineId, queuedSends, errorOwner);
      return;
    }

    const state = this.getState();
    const wasSelected = state.selectedSession?.id === tempId;
    const useNavigation = wasSelected && this.navigateToSession !== undefined;
    this.setState({
      sessions: replacePendingSessionInList(state.sessions, tempId, cachedSession),
      sessionActivities: omitSessionActivity(state.sessionActivities, tempId),
      sendingPrompts: moveRecordKey(state.sendingPrompts, tempId, cachedSession.id),
      clientQueuedSessionMessages: moveRecordKey(state.clientQueuedSessionMessages, tempId, cachedSession.id),
      ...(!useNavigation && wasSelected ? { selectedSession: cachedSession, status: state.sessionStatuses[cachedSession.id], activity: state.sessionActivities[cachedSession.id], pendingAsk: state.sessionStatuses[cachedSession.id]?.pendingAsk, pendingDialogs: state.sessionStatuses[cachedSession.id]?.pendingDialogs ?? [], closedDialogs: [] } : {}),
      error: "",
    });
    this.applyReleasedCreatedSessions(releasedCreatedSessions, pending.machineId);
    if (wasSelected) await this.reconcileCompletedPendingSelection(pending, cachedSession);
    await this.flushQueuedPendingSends(cachedSession, pending.machineId, queuedSends, errorOwner);
  }

  /**
   * Complete the UI half of a create only while its selection route is still
   * current. The backend result, list replacement, cache moves, and queued
   * sends have already been settled above and must not depend on this guard.
   * A stale completion must not leave the removed temporary row selected.
   */
  private async reconcileCompletedPendingSelection(pending: PendingSessionStart, session: SessionInfo): Promise<void> {
    const navigation = pending.navigation;
    if (!pending.pendingUrlPublished && !navigationIsCurrent(navigation)) {
      this.clearUnreconciledPendingSelection(pending, session);
      return;
    }

    pending.expectedNavigation = this.pendingStartExpectedNavigation(pending);
    if (this.navigateToSession !== undefined) {
      try {
        const accepted = await this.navigateToSession(session, {
          ...(pending.pendingUrlPublished ? { replace: true, creationHandoff: true } : {}),
          expected: pending.expectedNavigation,
        });
        // A successful navigator intentionally changes the session URL, so its
        // selection-scope token becomes stale as a consequence of the write it
        // just authorized. Trust the navigator's guarded boolean and only
        // recover if it left this pending row selected.
        if (accepted && this.getState().selectedSession?.id !== pending.tempId) return;
        this.clearUnreconciledPendingSelection(
          pending,
          session,
          accepted || pending.pendingUrlPublished || !navigationIsCurrent(navigation)
            ? undefined
            : "Session started, but its navigation changed before selection completed. Select it from the session list.",
        );
      } catch (error) {
        this.clearUnreconciledPendingSelection(pending, session, `Session started, but it could not be selected: ${errorMessage(error)}`);
      }
      return;
    }

    try {
      await this.selectSession(session, { updateUrl: false, navigation });
      if (!navigationIsCurrent(navigation)) {
        this.clearUnreconciledPendingSelection(pending, session);
        return;
      }
      if (this.getState().selectedSession?.id !== session.id) {
        this.clearUnreconciledPendingSelection(pending, session, "Session started, but its selection changed before navigation completed. Select it from the session list.");
        return;
      }
      if (pending.pendingUrlPublished) this.updateUrl({ replace: true });
      else this.updateUrl();
    } catch (error) {
      this.clearUnreconciledPendingSelection(pending, session, `Session started, but it could not be selected: ${errorMessage(error)}`);
    }
  }

  private pendingStartExpectedNavigation(pending: PendingSessionStart): NavigationSelection {
    const current = this.navigationSelection();
    if (pending.pendingUrlPublished) return {
      machineId: pending.machineId,
      projectId: pending.originWorkspace.projectId,
      workspaceId: pending.workspaceId,
      sessionId: pending.tempId,
    };
    // An updateUrl:false start leaves an already selected session in the
    // address bar while its temporary row is rendered. Retain the route
    // session id captured before the start and refresh only the live surface.
    return { ...current, sessionId: pending.expectedNavigation.sessionId };
  }

  private clearUnreconciledPendingSelection(pending: PendingSessionStart, session: SessionInfo, message?: string): void {
    const selectedId = this.getState().selectedSession?.id;
    if (selectedId !== pending.tempId && selectedId !== session.id) return;
    this.clearActiveSession();
    if (message !== undefined) {
      this.browserErrors.report(
        workspaceBrowserErrorScope(pending.machineId, pending.originWorkspace.projectId, pending.workspaceId),
        message,
      );
    }
  }

  private failPendingSessionStart(tempId: string, error: unknown): void {
    const pending = this.pendingSessionStarts.get(tempId);
    if (pending === undefined) return;
    this.pendingSessionStarts.delete(tempId);
    forgetCachedNewSession(tempId, pending.machineId);
    const wasDiscarded = pending.discarded;
    // The pending start is dead: stop routing its dialog frames (a card on the
    // failed row could never be answered) and drop the early-subscribed socket
    // so it stops reconnecting against a session that may not exist.
    pending.discarded = true;
    if (this.getState().selectedSession?.id === tempId) this.socket.close();
    const releasedCreatedSessions = this.takeSuppressedCreatedSessionsFor(pending.cwd, pending.machineId);
    const isCurrentPendingStart = this.isCurrentPendingStart(pending);
    if (wasDiscarded) {
      this.applyReleasedCreatedSessions(releasedCreatedSessions, pending.machineId);
      return;
    }
    const message = errorMessage(error);
    const failureMessage = `Failed to start session: ${message}`;
    if (!isCurrentPendingStart) {
      // The temporary row belongs to the workspace that started it, even after
      // navigation reset the workspace-scoped session list. Report the late
      // failure at that retained workspace scope so it is visible on return
      // without attributing it to the newer selection.
      this.browserErrors.report(workspaceBrowserErrorScope(pending.machineId, pending.originWorkspace.projectId, pending.originWorkspace.id), failureMessage);
      this.applyReleasedCreatedSessions(releasedCreatedSessions, pending.machineId);
      return;
    }
    const state = this.getState();
    const activity = failedPendingSessionActivity(tempId, message, pending.queuedSends.length);
    const hasPendingRow = state.sessions.some((session) => session.id === tempId);
    this.setState({
      sessions: hasPendingRow ? state.sessions : [pending.session, ...state.sessions],
      sessionActivities: { ...state.sessionActivities, [tempId]: activity },
      activity: state.selectedSession?.id === tempId ? activity : state.activity,
      // Open cards on the failed row are dead: the create is gone, so no
      // answer could ever reach the daemon. Settled outcomes stay as history.
      ...(state.selectedSession?.id === tempId ? { pendingDialogs: [] } : {}),
    });
    this.reportSessionError(pending.session, pending.machineId, failureMessage, this.captureSessionErrorOwner(pending.session, pending.originWorkspace));
    this.applyReleasedCreatedSessions(releasedCreatedSessions, pending.machineId);
  }

  private isCurrentPendingStart(pending: PendingSessionStart): boolean {
    const state = this.getState();
    return selectedMachineId(state) === pending.machineId
      && state.selectedWorkspace?.id === pending.workspaceId
      && state.selectedWorkspace.projectId === pending.originWorkspace.projectId;
  }

  private hasPendingStartFor(cwd: string, machineId: string): boolean {
    // A discarded start is dead: its row was deleted and its create result is
    // awaited only for cleanup. It must not hold this workspace's created-
    // announcement park open — that gate keeps parked sessions out of every
    // refresh, so a leaked discarded entry here strips open chats from the
    // list for the rest of the page session.
    // A pipeline start never creates a backend session (its row id is client-
    // fabricated and the run launches over /api/pipeline-runs), so no
    // session.created broadcast can ever belong to one. It stays in the map
    // for the whole page session — including restored rows after a reload —
    // so letting it hold this gate open parked every real created
    // announcement for the workspace until the page died: relay successors
    // and other-device sessions only appeared after a manual refresh
    // (created-suppressed vanish-diag evidence 2026-11-30..12-02).
    return Array.from(this.pendingSessionStarts.values()).some((pending) => pending.cwd === cwd && pending.machineId === machineId && !pending.discarded && pending.pipeline !== true);
  }

  private isSuppressedCreatedSession(session: SessionInfo, machineId: string): boolean {
    const suppressed = this.suppressedCreatedSessions.get(session.id);
    if (suppressed === undefined) return false;
    if (suppressed.session.cwd !== session.cwd || suppressed.machineId !== machineId) return false;
    if (Date.now() - suppressed.parkedAt > SUPPRESSED_CREATED_TTL_MS) {
      this.suppressedCreatedSessions.delete(session.id);
      return false;
    }
    return true;
  }

  private takeSuppressedCreatedSessionsFor(cwd: string, machineId: string, resolvedSessionId?: string): SessionInfo[] {
    if (resolvedSessionId !== undefined) this.suppressedCreatedSessions.delete(resolvedSessionId);
    if (this.hasPendingStartFor(cwd, machineId)) return [];
    const released: SessionInfo[] = [];
    for (const [sessionId, suppressed] of this.suppressedCreatedSessions) {
      if (suppressed.session.cwd !== cwd || suppressed.machineId !== machineId) continue;
      this.suppressedCreatedSessions.delete(sessionId);
      released.push(suppressed.session);
    }
    return released;
  }

  private applyReleasedCreatedSessions(sessions: readonly SessionInfo[], machineId: string): void {
    if (sessions.length === 0 || selectedMachineId(this.getState()) !== machineId) return;
    const state = this.getState();
    // Every released chat must land everywhere its workspace is already
    // loaded: the live list when this workspace is on screen, and the
    // per-workspace cache a later navigation restores — a loaded workspace
    // is never re-fetched on return. The release paths that ran while the
    // user was on another workspace previously wrote neither surface, so
    // chats parked during a slow "+ New Chat" (relay successors, other
    // devices) were deleted from the park unapplied and stayed invisible
    // until a full page refresh (created-suppressed journal evidence
    // 2026-12-22..25, rbowen).
    let cachedLists: Record<string, SessionInfo[]> | undefined;
    for (const session of sessions) {
      const cached = state.sessionsByWorkspacePath[session.cwd];
      if (cached === undefined || cached.some((candidate) => candidate.id === session.id)) continue;
      (cachedLists ??= { ...state.sessionsByWorkspacePath })[session.cwd] = [session, ...cached];
    }
    const existingIds = new Set(state.sessions.map((session) => session.id));
    const releasedForView = sessions.filter((session) => session.cwd === state.selectedWorkspace?.path && !existingIds.has(session.id));
    vanishDiag("created-released", { cwd: sessions[0]?.cwd, machineId, count: sessions.length, cached: cachedLists !== undefined, listed: releasedForView.length > 0 });
    if (cachedLists === undefined && releasedForView.length === 0) return;
    this.setState({
      ...(cachedLists !== undefined ? { sessionsByWorkspacePath: cachedLists } : {}),
      ...(releasedForView.length > 0 ? { sessions: [...releasedForView.reverse(), ...state.sessions] } : {}),
    });
  }

  private mergePendingStartSessions(cwd: string, sessions: SessionInfo[], machineId: string): SessionInfo[] {
    const pending = this.getState().sessions.filter((session): session is ClientPendingStartSessionInfo => isClientPendingStartSessionInfo(session) && session.cwd === cwd && session.machineId === machineId);
    if (pending.length === 0) return sessions;
    const pendingIds = new Set(pending.map((session) => session.id));
    return [...pending, ...sessions.filter((session) => !pendingIds.has(session.id))];
  }

  private async recreateCachedNewSession(
    session: SessionInfo,
    options: SessionSelectionOptions | undefined,
    selectionSeq: number,
    errorOwner = this.captureSessionErrorOwner(session),
  ): Promise<void> {
    const machineId = selectedMachineId(this.getState());
    const expected = this.navigationSelection();
    try {
      const replacement = await this.api.startSession(session.cwd, machineId);
      if (!this.isCurrentSessionSelection(session.id, machineId, selectionSeq)) return;
      rememberCachedNewSession(replacement, machineId);
      moveDraft(this.sessionCacheKey(session.id), this.sessionCacheKey(replacement.id));
      moveStagedAttachments(this.sessionCacheKey(session.id), this.sessionCacheKey(replacement.id));
      forgetCachedNewSession(session.id, machineId);
      const cachedReplacement = markCachedNewSessionInfo(replacement, machineId);
      const wasSelected = this.getState().selectedSession?.id === session.id;
      this.setState({ sessions: [cachedReplacement, ...this.getState().sessions.filter((candidate) => candidate.id !== session.id)], error: "" });
      if (wasSelected && this.navigateToSession !== undefined) {
        // Surface-only navigation retains this selection load. Carry its latest
        // surface, but keep the initiating hierarchy/session expectation so the
        // host still rejects a genuinely newer selection destination.
        const latest = this.navigationSelection();
        const accepted = await this.navigateToSession(cachedReplacement, {
          ...(options?.updateUrl === false ? { replace: true } : {}),
          expected: { ...expected, tool: latest.tool, view: latest.view },
        });
        // The replacement is durable, but rejected navigation does not grant
        // permission to select it or rewrite the newer URL. Retire only our
        // removed cached selection while the route owner finishes restoring.
        if (!accepted && this.isCurrentSessionSelection(session.id, machineId, selectionSeq)) {
          this.clearActiveSession();
        }
      } else {
        await this.selectSession(cachedReplacement, { updateUrl: false });
        this.updateUrl(options?.updateUrl === false ? { replace: true } : undefined);
      }
    } catch (error) {
      this.reportSessionError(session, machineId, error, errorOwner);
    }
  }

  private markCachedNewSessionPersisted(session: SessionInfo): void {
    if (!isCachedNewSessionInfo(session)) return;
    const latest = this.getState().sessions.find((candidate) => candidate.id === session.id) ?? session;
    this.replaceSession(stripCachedNewSessionMarker(latest));
  }

  private async applyCommandResult(result: CommandResult, expected: NavigationSelection): Promise<void> {
    if (result.type === "select") {
      this.setState({ commandDialog: result });
      return;
    }
    if (result.type === "tree") {
      this.setState({ treeDialog: result.tree });
      return;
    }
    const message = result.type === "unsupported" ? result.message : result.message;
    if (message !== undefined && message !== "") this.setState({ messages: [...this.getState().messages, textMessage(result.type === "unsupported" ? "system" : "tool", message)] });
    if (result.type !== "done" || result.session === undefined) return;

    if (result.promptDraft !== undefined) saveDraft(this.sessionCacheKey(result.session.id), result.promptDraft);
    const current = this.getState().selectedSession;
    const sessions = [result.session, ...this.getState().sessions.filter((session) => session.id !== result.session?.id)];
    this.setState({ sessions, ...(current?.id === result.session.id ? { selectedSession: result.session } : {}) });
    if (current?.id === result.session.id) return;
    if (!this.navigationSelectionMatchesState(expected)) return;
    if (this.navigateToSession !== undefined) {
      await this.navigateToSession(result.session, { expected });
      return;
    }
    await this.selectSession(result.session);
  }

  private applyCreatedSession(session: SessionInfo) {
    const state = this.getState();
    const machineId = selectedMachineId(state);
    const isCurrentWorkspace = state.selectedWorkspace?.path === session.cwd;
    if (isCurrentWorkspace && this.hasPendingStartFor(session.cwd, machineId)) {
      vanishDiag("created-suppressed", { sessionId: session.id, cwd: session.cwd, machineId });
      this.suppressedCreatedSessions.set(session.id, { session, machineId, parkedAt: Date.now() });
      return;
    }
    // The event drives every already-loaded list for this workspace: the open
    // workspace view and the per-workspace cache, so returning to the
    // workspace does not resurrect a list that predates the session. Lists
    // for unloaded workspaces stay unloaded — opening the workspace fetches
    // fresh server truth, so a single-entry list is never fabricated here.
    const upsert = (list: readonly SessionInfo[]): SessionInfo[] =>
      list.some((candidate) => candidate.id === session.id) ? [...list] : [session, ...list];
    const cached = state.sessionsByWorkspacePath[session.cwd];
    this.setState({
      ...(cached !== undefined ? { sessionsByWorkspacePath: { ...state.sessionsByWorkspacePath, [session.cwd]: upsert(cached) } } : {}),
      ...(isCurrentWorkspace ? { sessions: upsert(state.sessions) } : {}),
    });
    if (isCurrentWorkspace) vanishDiag("created-upsert", { sessionId: session.id, cwd: session.cwd, machineId });
  }

  private applyActivity(activity: SessionActivity) {
    this.setState({
      sessionActivities: { ...this.getState().sessionActivities, [activity.sessionId]: activity },
      activity: this.getState().selectedSession?.id === activity.sessionId ? activity : this.getState().activity,
    });
  }

  private applyStatus(status: SessionStatus) {
    const state = this.getState();
    const isSelected = state.selectedSession?.id === status.sessionId;
    const clearsStaleActivity = state.sessionActivities[status.sessionId]?.phase === "active" && !isSessionActive(status);
    const messageCount = status.messageCount;
    const cachedLists = messageCount === undefined
      ? undefined
      : this.patchLoadedWorkspaceLists(status.sessionId, (session) => ({ ...session, messageCount }));
    this.setState({
      sessionStatuses: { ...state.sessionStatuses, [status.sessionId]: status },
      ...sessionMessageCountPatch(state, status.sessionId, status.messageCount),
      ...(cachedLists !== undefined ? { sessionsByWorkspacePath: cachedLists } : {}),
      ...(clearsStaleActivity ? { sessionActivities: omitSessionActivity(state.sessionActivities, status.sessionId) } : {}),
      status: isSelected ? status : state.status,
      activity: isSelected && clearsStaleActivity ? undefined : state.activity,
      // The daemon owns whether an ask is open, so every status it publishes is
      // authoritative for the selected session's card, including its removal.
      ...(isSelected ? { pendingAsk: status.pendingAsk } : {}),
      // Same for extension dialogs: the status projection is authoritative for
      // the open list. Closed-card outcomes are event/response-driven instead,
      // so a status without the dialog simply drops it from the open list.
      ...(isSelected ? { pendingDialogs: status.pendingDialogs ?? [] } : {}),
    });
  }

  private applyOpenedDialog(dialog: PendingExtensionDialog): void {
    const state = this.getState();
    if (state.selectedSession === undefined) return;
    // Events apply exactly once, so an id already on screen means this frame
    // was already reflected (e.g. a rehydrated open) and must not duplicate
    // the card.
    if (state.pendingDialogs.some((pending) => pending.dialogId === dialog.dialogId)) return;
    this.setState({ pendingDialogs: [...state.pendingDialogs, dialog] });
  }

  private applyClosedDialog(dialogId: string, reason: ExtensionDialogCloseReason, answer: ExtensionDialogAnswer | undefined): void {
    // A close for a dialog that is not on screen is already reflected here
    // (e.g. the answering browser's own response landed first), so it must not
    // clear or duplicate other cards.
    const dialog = this.getState().pendingDialogs.find((pending) => pending.dialogId === dialogId);
    if (dialog === undefined) return;
    this.recordClosedDialog({ dialog, reason, ...(answer === undefined ? {} : { answer }) });
  }

  private recordClosedDialog(closed: ClosedExtensionDialog, sessionId = this.getState().selectedSession?.id, machine = selectedMachineId(this.getState())): void {
    if (sessionId === undefined) return;
    const key = machineSessionKey(machine, sessionId);
    const state = this.getState();
    const visible = state.selectedSession?.id === sessionId && selectedMachineId(state) === machine;
    const previous = this.closedDialogsBySession.get(key) ?? (visible ? state.closedDialogs : []);
    if (previous.some(entry => entry.dialog.dialogId === closed.dialog.dialogId)) return;
    const dialogs = [...previous, closed];
    this.closedDialogsBySession.set(key, dialogs);
    if (visible) this.setState({
      pendingDialogs: state.pendingDialogs.filter(pending => pending.dialogId !== closed.dialog.dialogId),
      closedDialogs: dialogs,
    });
  }

  dismissClosedDialog(dialogId: string): void {
    const state = this.getState();
    if (!state.selectedSession || !state.closedDialogs.some(entry => entry.dialog.dialogId === dialogId)) return;
    const dialogs = state.closedDialogs.filter(entry => entry.dialog.dialogId !== dialogId);
    this.closedDialogsBySession.set(this.sessionCacheKey(state.selectedSession.id), dialogs);
    this.setState({ closedDialogs: dialogs });
  }

  private applyOpenedAsk(ask: PendingAskUser): void {
    const state = this.getState();
    if (state.selectedSession === undefined) return;
    // A superseded ask keeps its draft: the read-only record of an ask the user
    // never submitted must still be able to show what they had typed.
    this.setState({ pendingAsk: ask });
  }

  private applyClosedAsk(askId: string): void {
    // A close for an ask that is not the one on screen is already reflected here
    // (typically the supersede half of an open), so it must not clear the card.
    if (this.getState().pendingAsk?.askId !== askId) return;
    this.setState({ pendingAsk: undefined });
  }

  private applySessionName(sessionId: string, name: string | undefined) {
    const rename = (session: SessionInfo): SessionInfo => {
      if (session.id !== sessionId) return session;
      const next = { ...session };
      if (name === undefined || name === "") delete next.name;
      else next.name = name;
      return next;
    };
    const selectedSession = this.getState().selectedSession;
    const cachedLists = this.patchLoadedWorkspaceLists(sessionId, rename);
    this.setState({
      sessions: this.getState().sessions.map(rename),
      selectedSession: selectedSession === undefined ? undefined : rename(selectedSession),
      ...(cachedLists !== undefined ? { sessionsByWorkspacePath: cachedLists } : {}),
    });
  }

  /**
   * Rewrite one session inside every already-loaded per-workspace cache.
   * Returns the replacement map, or undefined when no loaded list contains
   * the session (callers then omit the field instead of writing an identical
   * map). Unloaded workspaces are never touched: their lists do not exist.
   */
  private patchLoadedWorkspaceLists(sessionId: string, patch: (session: SessionInfo) => SessionInfo): Record<string, SessionInfo[]> | undefined {
    const cached = this.getState().sessionsByWorkspacePath;
    let next: Record<string, SessionInfo[]> | undefined;
    for (const [path, list] of Object.entries(cached)) {
      if (!list.some((session) => session.id === sessionId)) continue;
      (next ??= { ...cached })[path] = list.map((session) => (session.id === sessionId ? patch(session) : session));
    }
    return next;
  }

  private applyEvent(event: SessionUiEvent) {
    // Notification revisions use their own join snapshot. Handle them before the
    // transcript watermark so a notification event sharing an already-seeded
    // transcript sequence cannot be lost.
    if (event.type === "notifications.inbox") {
      this.notifications?.applyInboxEvent(selectedMachineId(this.getState()), event);
      return;
    }
    const buffer = this.refreshEventBuffer;
    if (buffer !== undefined && this.isCurrentRefreshTarget(buffer.target)) {
      buffer.events.push(event);
      return;
    }
    // Drop events already reflected in the seeded join snapshot (committed
    // history + partial). Everything past the watermark applies exactly once,
    // so live content streams directly on top of the seeded partial.
    if (this.isStreamEventBelowWatermark(event)) return;

    // Status and activity arrive once per token (the server republishes them on
    // every transcript event). Buffer them alongside high-frequency transcript
    // deltas so the host component renders at most once per animation frame
    // instead of once per token. Coalescing these here is what keeps the prompt
    // editor's DOM stable during streaming, so in-progress touch gestures (e.g.
    // the iOS long-press edit/paste callout) are not interrupted by a re-render.
    if (event.type === "status.update") {
      this.queueStatusUpdate(event.status);
      return;
    }
    if (event.type === "activity.update") {
      this.queueActivityUpdate(event.activity);
      return;
    }
    if (isHighFrequencyTranscriptEvent(event)) {
      this.queueTranscriptEvent(event);
      return;
    }

    this.flushPendingUpdates();
    // Ask frames are applied after the buffered status they were published with,
    // so the card follows the daemon's own open/close order.
    if (event.type === "ask.opened") {
      this.applyOpenedAsk(event.ask);
      return;
    }
    if (event.type === "ask.closed") {
      this.applyClosedAsk(event.askId);
      return;
    }
    if (event.type === "dialog.opened") {
      this.applyOpenedDialog(event.dialog);
      return;
    }
    if (event.type === "dialog.closed") {
      this.applyClosedDialog(event.dialogId, event.reason, event.answer);
      return;
    }
    const transcript = this.transcripts.applyLiveEvent(this.getState().messages, event);
    if (transcript) {
      this.setState({ messages: transcript });
    } else if (event.type === "session.name") {
      this.applySessionName(event.sessionId, event.name);
    }
  }

  private queueTranscriptEvent(event: SessionUiEvent): void {
    this.pendingTranscriptEvents.push(event);
    this.schedulePendingFlush();
  }

  private queueStatusUpdate(status: SessionStatus): void {
    this.pendingStatusBySession.set(status.sessionId, status);
    this.schedulePendingFlush();
  }

  private queueActivityUpdate(activity: SessionActivity): void {
    this.pendingActivityBySession.set(activity.sessionId, activity);
    this.schedulePendingFlush();
  }

  // Session startup progress arrives while the daemon is still constructing the
  // session, so the target row is resolved by exact identity only: a session id
  // the browser already knows (an open), else the correlation token this browser
  // minted for its own create and the daemon echoed back. Matching neither means
  // the row is not one this browser shows — an agent's or another tab's session is
  // *deliberately* absent while a create is pending — so it is ignored rather than
  // guessed at. A resolved row goes through the normal activity buffer, rendering
  // like any other activity and staying batched per frame.
  private queueStartupProgress(event: SessionStartupProgressEvent): void {
    if (this.getState().sessions.some((session) => session.id === event.activity.sessionId)) {
      this.queueActivityUpdate(event.activity);
      return;
    }
    const pending = event.startupToken === undefined ? undefined : this.pendingSessionStarts.get(event.startupToken);
    if (pending === undefined || pending.discarded) return;
    this.learnPendingStartBackendSession(pending, event.activity.sessionId);
    // An idle startup phase means the daemon has nothing left to attribute, so
    // restore this row's own generic wording rather than clearing the text of a
    // creation request that has not returned yet.
    this.queueActivityUpdate(event.activity.phase === "idle"
      ? creatingPendingSessionActivity(pending.tempId, pending.queuedSends.length)
      : pendingStartActivity(event.activity, pending.tempId));
  }

  private learnPendingStartBackendSession(pending: PendingSessionStart, sessionId: string): void {
    if (sessionId === "" || pending.backendSessionId !== undefined) return;
    pending.backendSessionId = sessionId;
    if (this.getState().selectedSession?.id === pending.tempId) this.connectPendingStartSocket(pending);
  }

  /**
   * Subscribe the selected pending-start row to its constructing session.
   * `session_start` dialogs park the create request until answered, so waiting
   * for readiness to subscribe would make them unanswerable; the per-session
   * event channel and (on this daemon version) the status route both serve a
   * session whose startup is still waiting on the user.
   */
  private connectPendingStartSocket(pending: PendingSessionStart): void {
    const backendSessionId = pending.backendSessionId;
    if (backendSessionId === undefined || pending.discarded) return;
    const ref: SessionRef = { id: backendSessionId, cwd: pending.cwd };
    this.socket.connect(
      ref,
      (event) => { this.applyPendingStartEvent(pending, event); },
      () => { this.resyncPendingStartDialogs(pending); },
      pending.machineId,
    );
    this.resyncPendingStartDialogs(pending);
  }

  /**
   * Recover dialogs that opened before this subscription connected (or during
   * a reconnect gap) from the daemon's status projection. The HTTP snapshot is
   * unordered against socket frames — dialogs the socket already opened or
   * closed are newer than anything it can say about them — so only genuinely
   * unknown opens are adopted, never a wholesale replace. A daemon that
   * predates mid-startup status answers 404 until readiness: tolerated, since
   * everything that opens from here still arrives as an event.
   */
  private resyncPendingStartDialogs(pending: PendingSessionStart): void {
    const backendSessionId = pending.backendSessionId;
    if (backendSessionId === undefined) return;
    void this.api.status({ id: backendSessionId, cwd: pending.cwd }, pending.machineId).then(
      (status) => {
        // Guard before applying: this unordered snapshot can land after the
        // readiness swap made the real session selected, and a stale replace
        // must not clobber the socket's fresher dialog state.
        if (pending.discarded || this.getState().selectedSession?.id !== pending.tempId) return;
        this.applyStatus(status);
        const state = this.getState();
        const knownIds = new Set<string>([
          ...state.pendingDialogs.map((pendingDialog) => pendingDialog.dialogId),
          ...state.closedDialogs.map((closed) => closed.dialog.dialogId),
        ]);
        const recovered = (status.pendingDialogs ?? []).filter((recoveredDialog) => !knownIds.has(recoveredDialog.dialogId));
        if (recovered.length > 0) this.setState({ pendingDialogs: [...state.pendingDialogs, ...recovered] });
      },
      () => undefined,
    );
  }

  /**
   * Route a constructing session's events onto its pending-start row. Only
   * dialog frames and their status reconciliation apply here: everything else
   * (transcript, activity, naming) is re-fetched authoritatively by the
   * readiness join, and routing it onto a temporary row would pollute state
   * keyed for a session that does not exist yet. Frames that arrive after the
   * row stopped being the selected pending start belong to the selection flow
   * that took over.
   */
  private applyPendingStartEvent(pending: PendingSessionStart, event: SessionUiEvent): void {
    if (pending.discarded || this.getState().selectedSession?.id !== pending.tempId) return;
    if (event.type === "dialog.opened") {
      this.applyOpenedDialog(event.dialog);
      return;
    }
    if (event.type === "dialog.closed") {
      this.applyClosedDialog(event.dialogId, event.reason, event.answer);
      return;
    }
    if (event.type === "status.update") this.applyPendingStartStatus(pending, event.status);
  }

  /**
   * Apply a constructing session's status from an ordered channel (the
   * socket's own status frame, or a dialog close response): the daemon's
   * projection is authoritative there, so the open list is replaced wholesale,
   * exactly as applyStatus does for a ready session. The per-session map stays
   * truthful too — the readiness swap seeds the selected status from it.
   */
  private applyPendingStartStatus(pending: PendingSessionStart, status: SessionStatus): void {
    this.applyStatus(status);
    if (pending.discarded || this.getState().selectedSession?.id !== pending.tempId) return;
    this.setState({ pendingDialogs: status.pendingDialogs ?? [] });
  }

  private schedulePendingFlush(): void {
    if (this.pendingFrame !== undefined) return;
    this.pendingFrame = requestAnimationFrame(() => {
      this.pendingFrame = undefined;
      this.flushPendingUpdates();
    });
  }

  // Apply buffered transcript deltas, activity, and status in one task. Activity
  // is applied before status to mirror the server's publish order, so an idle
  // status can clear the now-stale active activity it supersedes. Status and
  // activity are last-write-wins per session, so iterating the maps applies only
  // the latest buffered value per session. These writes run in a single task, so
  // Lit batches them into one render.
  flushPendingUpdates(): void {
    if (this.pendingTranscriptEvents.length > 0) {
      const events = this.pendingTranscriptEvents;
      this.pendingTranscriptEvents = [];
      let messages = this.getState().messages;
      for (const event of events) messages = this.transcripts.applyLiveEvent(messages, event) ?? messages;
      if (messages !== this.getState().messages) this.setState({ messages });
    }
    if (this.pendingActivityBySession.size > 0) {
      const activities = Array.from(this.pendingActivityBySession.values());
      this.pendingActivityBySession.clear();
      for (const activity of activities) this.applyActivity(activity);
    }
    if (this.pendingStatusBySession.size > 0) {
      const statuses = Array.from(this.pendingStatusBySession.values());
      this.pendingStatusBySession.clear();
      for (const status of statuses) this.applyStatus(status);
    }
  }

  private clearPendingUpdates(): void {
    this.refreshEventBuffer = undefined;
    this.pendingTranscriptEvents = [];
    this.pendingStatusBySession.clear();
    this.pendingActivityBySession.clear();
    if (this.pendingFrame === undefined) return;
    cancelAnimationFrame(this.pendingFrame);
    this.pendingFrame = undefined;
  }

  // Watermark filter for join-time exactly-once application. An event is below
  // the watermark when it belongs to the selected session's seeded snapshot
  // (`seq <= watermark.seq`); such events are already reflected in the committed
  // history + seeded partial and must be dropped. Events with no `seq` (which
  // should not occur on the per-session socket) are never dropped.
  private isStreamEventBelowWatermark(event: SessionUiEvent): boolean {
    // These effects are not part of the history/status/partial snapshot.
    if (event.type === "session.name" || event.type === "session.error" || event.type === "command.output") return false;
    const watermark = this.streamWatermark;
    if (watermark === undefined || watermark.sessionId !== this.getState().selectedSession?.id) return false;
    return event.seq !== undefined && event.seq <= watermark.seq;
  }
}

function selectedRefreshPartialJson(snapshot: SessionStreamSnapshot): string {
  return JSON.stringify(snapshot.partial ?? null);
}

function omitSessionActivity(activities: Record<string, SessionActivity>, sessionId: string): Record<string, SessionActivity> {
  return omitKey(activities, sessionId);
}

function omitKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([id]) => id !== key));
}

function omitKeys<T>(record: Record<string, T>, keys: readonly string[]): Record<string, T> {
  if (keys.length === 0) return record;
  const removed = new Set(keys);
  return Object.fromEntries(Object.entries(record).filter(([id]) => !removed.has(id)));
}

function moveRecordKey<T>(record: Record<string, T>, fromKey: string, toKey: string): Record<string, T> {
  if (fromKey === toKey || !(fromKey in record)) return record;
  const value = record[fromKey];
  if (value === undefined) return record;
  return { ...omitKey(record, fromKey), [toKey]: value };
}

function replacePendingSessionInList(sessions: readonly SessionInfo[], pendingSessionId: string, resolvedSession: SessionInfo): SessionInfo[] {
  const next: SessionInfo[] = [];
  let inserted = false;
  for (const session of sessions) {
    if (session.id === pendingSessionId) {
      if (!inserted) {
        next.push(resolvedSession);
        inserted = true;
      }
      continue;
    }
    if (session.id === resolvedSession.id) continue;
    next.push(session);
  }
  if (!inserted) return [resolvedSession, ...next];
  return next;
}

function navigationIsCurrent(navigation: NavigationFreshness | undefined): boolean {
  return navigation === undefined || navigation.isCurrent();
}

function isClientPendingStartSessionInfo(session: SessionInfo | undefined): session is ClientPendingStartSessionInfo {
  return session !== undefined && "clientPendingStart" in session && session.clientPendingStart === true;
}

/**
 * Re-label a startup report onto the browser's own pending create row.
 *
 * The daemon's startup marker is dropped: this row stands for a create the user
 * asked for and is waiting on, which the browser has always reported as active
 * work in progress, rather than for a session the daemon is opening. Only the
 * phase text is borrowed, so the row keeps its own `creating · ` appearance.
 */
function pendingStartActivity(activity: SessionActivity, sessionId: string): SessionActivity {
  return {
    sessionId,
    phase: activity.phase,
    label: activity.label,
    ...(activity.detail === undefined ? {} : { detail: activity.detail }),
    at: activity.at,
  };
}

function pipelineRunActivity(sessionId: string, runId: string): SessionActivity {
  return {
    sessionId,
    phase: "active",
    label: "Pipeline run",
    detail: `${runId} · send status / approve / revise`,
    at: new Date().toISOString(),
  };
}

/** A pipeline row before its first send: nothing is being created or booted —
 * the run only starts when the user sends the first message, so the generic
 * "Creating session · waiting for the backend session" wording would lie. */
function pipelineLaunchPendingActivity(sessionId: string): SessionActivity {
  return {
    sessionId,
    phase: "active",
    label: "Pipeline launch pending",
    detail: "Nothing is booting — send a message to start the pipeline run",
    at: new Date().toISOString(),
  };
}

function creatingPendingSessionActivity(sessionId: string, queuedCount = 0): SessionActivity {
  return {
    sessionId,
    phase: "active",
    label: "Creating session",
    detail: queuedCount > 0 ? `${String(queuedCount)} queued ${queuedCount === 1 ? "message" : "messages"} will send when the backend session is ready` : "Waiting for the backend session to be ready",
    at: new Date().toISOString(),
  };
}

function failedPendingSessionActivity(sessionId: string, message: string, queuedCount = 0): SessionActivity {
  const queuedDetail = queuedCount > 0 ? ` · ${String(queuedCount)} queued ${queuedCount === 1 ? "message" : "messages"} kept below` : "";
  return {
    sessionId,
    phase: "error",
    label: "Session creation failed",
    detail: `${message}${queuedDetail}`,
    at: new Date().toISOString(),
  };
}

function queuedSessionMessagePreview(queued: QueuedPendingSessionSend): QueuedSessionMessage {
  if (queued.type === "prompt") {
    return { kind: queued.streamingBehavior === "steer" ? "steer" : "followUp", text: queuedPromptPreviewText(queued.text, queued.attachments) };
  }
  return { kind: "followUp", text: queued.text };
}

function queuedPromptPreviewText(text: string, attachments: PromptAttachment[] | undefined): string {
  const attachmentText = queuedAttachmentSummary(attachments);
  if (attachmentText === undefined) return text;
  const trimmed = text.trim();
  return trimmed === "" ? attachmentText : `${text}\n\n${attachmentText}`;
}

function queuedAttachmentSummary(attachments: PromptAttachment[] | undefined): string | undefined {
  if (attachments === undefined || attachments.length === 0) return undefined;
  const names = attachments.map((attachment) => attachment.name?.trim()).filter((name): name is string => name !== undefined && name !== "");
  const count = attachments.length;
  const label = `${String(count)} ${count === 1 ? "attachment" : "attachments"}`;
  if (names.length === 0) return `[${label} queued]`;
  const shownNames = names.slice(0, 3).join(", ");
  const suffix = names.length > 3 ? `, +${String(names.length - 3)} more` : "";
  return `[${label} queued: ${shownNames}${suffix}]`;
}

function uniqueSessionsById(sessions: readonly SessionInfo[]): SessionInfo[] {
  const seen = new Set<string>();
  const unique: SessionInfo[] = [];
  for (const session of sessions) {
    if (seen.has(session.id)) continue;
    seen.add(session.id);
    unique.push(session);
  }
  return unique;
}

function bulkFailureMessages(failures: readonly SessionBulkFailure[]): string[] {
  return failures.map((failure) => `${failure.sessionId}: ${failure.error}`);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionMessageCountPatch(state: AppState, sessionId: string, messageCount: number | undefined): Pick<Partial<AppState>, "sessions" | "selectedSession"> {
  if (messageCount === undefined) return {};

  const sessionsChanged = state.sessions.some((session) => session.id === sessionId && session.messageCount !== messageCount);
  const sessions = sessionsChanged
    ? state.sessions.map((session) => session.id === sessionId ? { ...session, messageCount } : session)
    : undefined;
  const selectedSession = state.selectedSession?.id === sessionId && state.selectedSession.messageCount !== messageCount
    ? { ...state.selectedSession, messageCount }
    : state.selectedSession;

  return {
    ...(sessions === undefined ? {} : { sessions }),
    ...(selectedSession !== state.selectedSession ? { selectedSession } : {}),
  };
}

function isHighFrequencyTranscriptEvent(event: SessionUiEvent): boolean {
  return event.type === "assistant.delta" || event.type === "assistant.thinking.delta" || event.type === "shell.chunk";
}

function isSessionNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.message.toLowerCase().includes("session not found");
}


/** Map a queued prompt send to a pipeline command, or undefined when the
 * text is not one. Only consulted after the run launch was attempted. */
function pipelineCommandOf(queued: QueuedPendingSessionSend): "status" | "approve" | "revise" | undefined {
  if (queued.type !== "prompt") return undefined;
  const text = queued.text.trim().toLowerCase();
  if (text === "status" || text === "run status") return "status";
  if (text === "approve") return "approve";
  if (text === "revise") return "revise";
  return undefined;
}

/** The registry card as render state; decided/decisionPending resolved from
 * this client's decision bookkeeping. */
function pipelineCardOf(memory: PipelineRunMemory | undefined): PipelineDecisionCard | undefined {
  const card = memory?.card;
  if (card === undefined) return undefined;
  const key = `${card.questionId}@${String(card.revision)}`;
  return {
    questionId: card.questionId,
    ...(card.artifactSha256 === undefined ? {} : { artifactSha256: card.artifactSha256 }),
    revision: card.revision,
    ...(card.stage === undefined ? {} : { stage: card.stage }),
    decided: card.decidedKeys.includes(key),
    decisionPending: card.decideInFlight === key,
  };
}

/** Human status line rendered from the run's event-stream memory: live phase
 * (+ worker-dispatch queue detail) or the terminal close status. */
function pipelineStatusSummary(memory: PipelineRunMemory | undefined): string {
  const phase = memory !== undefined && memory.phase !== "" ? memory.phase : "UNKNOWN";
  const closeStatus = memory?.lifecycle === "finished" ? memory.closeStatus ?? "unknown" : undefined;
  const queue = memory?.detail;
  return `${phase}${closeStatus === undefined ? "" : ` (${closeStatus})`}${queue === undefined ? "" : " · " + queue}`;
}

/** Human line for an approval receipt (accepted or rejected). */
function pipelineDecisionSummary(receipt: Record<string, unknown>): string {
  if (receipt["accepted"] === true) {
    const decision = typeof receipt["decision"] === "string" ? receipt["decision"] : "decision";
    const decisionId = typeof receipt["decisionId"] === "string" ? receipt["decisionId"] : "";
    return `${decision} · ${decisionId}`;
  }
  const reason = typeof receipt["reason"] === "string" ? receipt["reason"] : "rejected";
  const detail = typeof receipt["detail"] === "string" ? receipt["detail"] : "";
  return `rejected · ${reason}${detail === "" ? "" : ` · ${detail}`}`;
}
