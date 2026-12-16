/**
 * The skill and rule lists of a top-level session that is still starting. A session publishes its lists for callers
 * that name no session only once it holds its agent id (`holdProcessSnapshots`); its own extension and custom-tool
 * factories run before that. While one of those factory calls runs ({@link openStartupFactory} inside
 * {@link withStartupSnapshots}), `skill://` and `rule://` without a context resolve against the starting session's
 * lists. Callbacks a factory registers run outside any startup scope ({@link withoutStartupSnapshots}), and the
 * process-wide lists themselves are untouched.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Rule } from "../capability/rule";
import type { Skill } from "../extensibility/skills";

/** The lists a starting session's own factories read. */
export interface StartupSnapshots {
	readonly skills: readonly Skill[];
	readonly rules: readonly Rule[];
}

interface StartupScope {
	/** The starting session's lists. */
	lists: StartupSnapshots | undefined;
	/** Whether `skill://` and `rule://` read `lists` here: only within one factory call, until its loader is done with it. */
	active: boolean;
}

const startupScope = new AsyncLocalStorage<StartupScope>();

/**
 * Runs `load` (a session's factory loading) so that each factory call it opens with {@link openStartupFactory} reads
 * `snapshots`. Nothing else in `load` reads them, and they are gone once `load` settles.
 */
export async function withStartupSnapshots<T>(snapshots: StartupSnapshots, load: () => Promise<T>): Promise<T> {
	const scope: StartupScope = { lists: snapshots, active: false };
	try {
		return await startupScope.run(scope, load);
	} finally {
		scope.lists = undefined;
	}
}

/** One factory call's startup scope ({@link openStartupFactory}). */
export interface StartupFactoryScope {
	/** Calls `factory` inside the scope and returns what it returns, untouched. */
	run<T>(factory: () => T): T;
	/** Ends the scope. The loader calls it once its own `await` of the factory's return has finished. */
	end(): void;
}

/**
 * Opens the startup scope of one extension or custom-tool factory call, when a session is starting. The loader calls
 * the factory through `run`, awaits its return as it would without the scope, and calls `end` in a `finally`.
 *
 * Work the factory queues before it returns can run before the loader's `await` resumes, and then still sees the
 * starting session's lists. That is narrower than publishing the lists before the factories run, which let work a
 * factory left behind see them for as long as the session held them.
 */
export function openStartupFactory(): StartupFactoryScope {
	const lists = startupScope.getStore()?.lists;
	if (!lists) return { run: factory => factory(), end: () => {} };
	const scope: StartupScope = { lists, active: true };
	return {
		run: factory => startupScope.run(scope, factory),
		end: () => {
			scope.active = false;
		},
	};
}

/**
 * Runs `start` with no starting session's lists: a session created or disposed inside another session's factory, and
 * every callback a factory registers.
 */
export function withoutStartupSnapshots<T>(start: () => T): T {
	return startupScope.run({ lists: undefined, active: false }, start);
}

/** The starting session's lists while one of its own factory calls runs; undefined everywhere else. */
export function startupSnapshots(): StartupSnapshots | undefined {
	const scope = startupScope.getStore();
	return scope?.active ? scope.lists : undefined;
}
