/**
 * The process-wide skill and rule lists a top-level session publishes for callers that name no session: the lists
 * `skill://` and `rule://` fall back to ({@link getActiveSkills}, {@link getActiveRules}), which the TUI's `skill://`
 * completion and a worker thread's rules read.
 *
 * Holds stack, like the settings holds (`bindEffects`, `initializeWithSettings`): a new hold publishes its lists, and
 * a hold's later list (a skill reload, a prompt rebuild's rules) is published at once and moves the hold to the top,
 * as each session's refresh republished its list before. Releasing a hold hands each list it published back to the
 * newest remaining hold or, once none is left, to what the process held before the first one. A list set outside the
 * holds in the meantime (a worker thread mirrors its host's rules) stays, unless a hold published over it since.
 */
import { getActiveRules, type Rule, setActiveRules } from "../capability/rule";
import { getActiveSkills, type Skill, setActiveSkills } from "../extensibility/skills";

/** What one session publishes while it holds the process snapshots. */
export interface ProcessSnapshots {
	skills: readonly Skill[];
	rules: readonly Rule[];
}

/** One session's hold on the process snapshots ({@link holdProcessSnapshots}). */
export interface ProcessSnapshotHold {
	/** Replaces this hold's skills and publishes them; the hold becomes the newest. */
	readonly setSkills: (skills: readonly Skill[]) => void;
	/** Replaces this hold's rules and publishes them; the hold becomes the newest. */
	readonly setRules: (rules: readonly Rule[]) => void;
	/** Ends the hold and hands the snapshots back. Idempotent; never ends another holder's hold. */
	readonly release: () => void;
}

/** One outstanding hold's lists, and its number: how many holds had been taken, or raised, when it last was. */
interface Held extends ProcessSnapshots {
	number: number;
}

const holds: Held[] = [];
/** How many holds have been taken or raised so far, outstanding or not. */
let taken = 0;
/** What the process published before the first outstanding hold; published again once the last is released. */
let unheld: ProcessSnapshots | undefined;

/** Publishes `snapshots` until the returned hold is released (see the module comment for the stacking). */
export function holdProcessSnapshots(snapshots: ProcessSnapshots): ProcessSnapshotHold {
	if (holds.length === 0) unheld = { skills: getActiveSkills(), rules: getActiveRules() };
	const hold: Held = { ...snapshots, number: ++taken };
	holds.push(hold);
	publish();
	return {
		setSkills: skills => {
			hold.skills = skills;
			if (raise(hold) && getActiveSkills() !== skills) setActiveSkills(skills);
		},
		setRules: rules => {
			hold.rules = rules;
			if (raise(hold) && getActiveRules() !== rules) setActiveRules(rules);
		},
		release: () => {
			const index = holds.indexOf(hold);
			if (index === -1) return;
			holds.splice(index, 1);
			publish(hold);
			if (holds.length === 0) unheld = undefined;
		},
	};
}

/**
 * Moves an outstanding hold to the top with a new number, as its session refreshed a list last, so it counts as newer
 * than every startup that began before; false for a released hold.
 */
function raise(hold: Held): boolean {
	const index = holds.indexOf(hold);
	if (index === -1) return false;
	holds.splice(index, 1);
	hold.number = ++taken;
	holds.push(hold);
	return true;
}

/** How many holds have been taken or raised so far: a mark to pass to {@link isProcessSnapshotHeldSince}. */
export function processSnapshotHoldMark(): number {
	return taken;
}

/** Whether a hold taken or raised after `mark` ({@link processSnapshotHoldMark}) is still outstanding. */
export function isProcessSnapshotHeldSince(mark: number): boolean {
	return (holds.at(-1)?.number ?? 0) > mark;
}

function publish(released?: ProcessSnapshots): void {
	const newest = holds.at(-1) ?? unheld;
	if (!newest) return;
	const skills = getActiveSkills();
	if (skills !== newest.skills && (!released || skills === released.skills)) setActiveSkills(newest.skills);
	const rules = getActiveRules();
	if (rules !== newest.rules && (!released || rules === released.rules)) setActiveRules(newest.rules);
}

/** Drops every outstanding hold without publishing, so a test that left a session undisposed cannot leak its hold. */
export function resetProcessSnapshotsForTests(): void {
	holds.length = 0;
	unheld = undefined;
}
