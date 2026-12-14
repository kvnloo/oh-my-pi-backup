import { expect, it } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { TempDir } from "@oh-my-pi/pi-utils";

/** A client over the scripted RPC agent; `modes` picks the fixture's mode settings. */
function clientFor(directory: string, modes?: "default-on"): RpcClient {
	return new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "..", "fixtures", "fork-rpc-agent.ts"), directory],
		cwd: directory,
		env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1", ...(modes && { FORK_RPC_MODES: modes }) },
	});
}

it("get_state reports modes that settings turn on by default, and follows the slash commands that turn them off", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-");
	const client = clientFor(dir.path(), "default-on");
	try {
		await client.start();
		const on = await client.getState();
		expect(on).toMatchObject({
			advisorEnabled: true,
			advisorActive: true,
			extendedContextEnabled: true,
			computerActive: true,
			fastModeSupported: true,
		});
		expect(on.advisors).toMatchObject([{ status: "running" }]);
		// Only provider and id: transport fields such as credential headers stay off the wire.
		expect(on.advisors[0]?.model).toEqual({ provider: "anthropic", id: "claude-sonnet-4-5" });

		for (const command of ["/advisor off", "/extended-context off", "/computer off"]) {
			await client.promptAndWait(command);
		}
		expect(await client.getState()).toMatchObject({
			advisorEnabled: false,
			advisorActive: false,
			advisors: [],
			extendedContextEnabled: false,
			computerActive: false,
		});
	} finally {
		await client.stop();
	}
}, 30_000);

it("get_state reports every mode off when settings leave them off", async () => {
	using dir = TempDir.createSync("omp-rpc-mode-state-off-");
	const client = clientFor(dir.path());
	try {
		await client.start();
		expect(await client.getState()).toMatchObject({
			advisorEnabled: false,
			advisorActive: false,
			advisors: [],
			extendedContextEnabled: false,
			computerActive: false,
		});
	} finally {
		await client.stop();
	}
}, 30_000);
