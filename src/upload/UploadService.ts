import type { Logger } from '../Logger.js';
import { IntakeStatusSchema } from '../remote/contracts.js';
import { callForData } from '../remote/remoteData.js';
import { RemoteRefusalError, type RemoteCaller } from '../remote/RemoteSession.js';
import { RemoteArgument, RemoteTool } from '../remote/RemoteTool.js';
import { cleanText, MESSAGE_MAX } from '../untrusted.js';
import type { FtpCredentials } from './FtpCredentials.js';
import { checkTargetsLive, createMissing } from './ImageFolders.js';
import { ftpDirectory } from './remotePath.js';
import { DEFAULT_UPLOAD_OPTIONS, UploadJob, type UploadJobOptions } from './UploadJob.js';
import type { UploadManifest } from './UploadManifest.js';
import { type FolderMapping, type PlanBlocker, targetDirectory, type UploadPlan } from './UploadPlan.js';
import { type PlanOutcome, PlanOutcomeKind, sizeLimitsOf, type UploadPlanner } from './UploadPlanner.js';

const MAX_KEPT_PLANS = 20;

export class UploadBlockedError extends Error {
    constructor(readonly blockers: PlanBlocker[]) {
        super(`The upload did not start and nothing was created. ${blockers.map((blocker) => `${blocker.message} Fix: ${blocker.fix}`).join(' ')}`);
    }
}

export class UnknownPlanError extends Error {
    constructor() {
        super('No upload plan has that plan_id in this session. Call plan_upload first and show the plan to the user.');
    }
}

/**
 * Plans live in memory for this session; upload_photos runs only a plan made here. Before a run it checks the blockers
 * again (get_upload_target, estimate_upload_cost), creates the image folders and monitored FTP folders the plan lists,
 * checks that every planned folder has its live monitored FTP folder (list_image_folders) and that intake is not
 * turning photos away (get_intake_status), and fetches this app's FTP sub-login.
 */
export class UploadService {
    private readonly plans = new Map<string, UploadPlan>();
    private readonly jobs = new Map<string, UploadJob>();
    private readonly starting = new Map<string, Promise<UploadJob>>();

    constructor(
        private readonly planner: UploadPlanner,
        private readonly remote: RemoteCaller,
        private readonly credentials: FtpCredentials,
        private readonly manifest: () => Promise<UploadManifest>,
        private readonly logger: Logger,
        private readonly options: UploadJobOptions = DEFAULT_UPLOAD_OPTIONS,
    ) {}

    async plan(eventId: number, mappings: FolderMapping[]): Promise<PlanOutcome> {
        const outcome = await this.planner.plan(eventId, mappings);
        if (outcome.kind === PlanOutcomeKind.PLAN) {
            this.plans.set(outcome.plan.id, outcome.plan);
            this.evictOldPlans();
        }
        return outcome;
    }

    /** What would stop this plan now; upload_photos asks the user to approve only a plan with none. */
    async blockers(planId: string): Promise<PlanBlocker[]> {
        return (await this.planner.currentBlockers(this.planFor(planId))).blockers;
    }

    /** Beyond MAX_KEPT_PLANS, the oldest plans not uploading right now are forgotten, wherever they are in the list. */
    private evictOldPlans(): void {
        for (const planId of this.plans.keys()) {
            if (this.plans.size <= MAX_KEPT_PLANS) {
                return;
            }
            const job = this.jobs.get(planId);
            if (this.starting.has(planId) || (job !== undefined && !job.finished)) {
                continue;
            }
            this.plans.delete(planId);
            this.jobs.delete(planId);
        }
    }

    learnFileTypes(eventId: number): Promise<void> {
        return this.planner.learnFileTypes(eventId);
    }

    planFor(planId: string): UploadPlan {
        const plan = this.plans.get(planId);
        if (plan === undefined) {
            throw new UnknownPlanError();
        }
        return plan;
    }

    job(planId: string): UploadJob | undefined {
        return this.jobs.get(planId);
    }

    /** Starts the plan in the background and returns at once; a running job for the plan is returned as it is. */
    start(planId: string): Promise<UploadJob> {
        const plan = this.planFor(planId);
        const running = this.jobs.get(planId);
        if (running !== undefined && !running.finished) {
            return Promise.resolve(running);
        }
        const starting = this.starting.get(planId) ?? this.launch(plan).finally(() => this.starting.delete(planId));
        this.starting.set(planId, starting);
        return starting;
    }

    private async launch(plan: UploadPlan): Promise<UploadJob> {
        const { target, blockers } = await this.planner.currentBlockers(plan);
        if (blockers.length > 0) {
            throw new UploadBlockedError(blockers);
        }
        await createMissing(this.remote, plan);
        await checkTargetsLive(this.remote, plan, Date.now());
        await this.checkIntakeOpen(plan.eventId);
        const access = await this.credentials.access();
        for (const folder of plan.folders) {
            ftpDirectory(access.eventsRoot, targetDirectory(folder.target));
        }

        const job = new UploadJob(plan, {
            access,
            renewAccess: (refused) => this.credentials.rotate(refused),
            manifest: await this.manifest(),
            limits: sizeLimitsOf(target),
            logger: this.logger,
            redact: (text) => this.credentials.redact(text),
        }, this.options);
        this.jobs.set(plan.id, job);
        void job.run();
        return job;
    }

    private async checkIntakeOpen(eventId: number): Promise<void> {
        const intake = await callForData(this.remote, RemoteTool.GET_INTAKE_STATUS, { [RemoteArgument.EVENT_ID]: eventId }, IntakeStatusSchema);
        const blocking = intake.blocked.filter((block) => block.turning_photos_away);
        if (blocking.length > 0) {
            const reasons = blocking.map((block) => cleanText(block.message, MESSAGE_MAX)).join(' ');
            const page = intake.intake_page === undefined ? '' : ` See ${intake.intake_page}`;
            throw new RemoteRefusalError(`EventPhotos IO is turning photos away for this event, so the upload did not start. ${reasons}${page}`);
        }
    }
}
