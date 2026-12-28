import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

function clock(seconds: number): string {
	return `${Math.floor(seconds / 60)
		.toString()
		.padStart(2, "0")}:${(seconds % 60).toString().padStart(2, "0")}`;
}

export default function sleepExtension(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "sleep",
		label: "Sleep",
		description:
			"Wait for a duration in seconds with live countdown progress. Cancellation ends the wait immediately. Does not launch a shell command.",
		promptSnippet: "Pause for a fixed duration with a cancellable countdown.",
		promptGuidelines: [
			"Use sleep instead of Bash sleep for intentional delays before checking external state. Prefer background wait for managed jobs or a service-native wait command when completion can be detected early. Include a short reason when useful.",
		],
		parameters: Type.Object({
			seconds: Type.Number({
				exclusiveMinimum: 0,
				maximum: 2_147_483.647,
				description: "Duration in seconds. Fractional seconds are supported.",
			}),
			reason: Type.Optional(
				Type.String({ description: "Why the delay is needed." }),
			),
		}),
		outputSchema: Type.Object({
			status: Type.Unsafe<"completed" | "cancelled">({
				type: "string",
				enum: ["completed", "cancelled"],
			}),
			seconds: Type.Number(),
			elapsedSeconds: Type.Number(),
			remainingSeconds: Type.Number(),
		}),
		async execute(_id, { seconds, reason }, signal, onUpdate) {
			const start = performance.now();
			const elapsed = () =>
				Math.min(seconds, (performance.now() - start) / 1000);
			const result = (status: "completed" | "cancelled" | "waiting") => {
				const elapsedSeconds = status === "completed" ? seconds : elapsed();
				const remainingSeconds = seconds - elapsedSeconds;
				const text = `${reason || "Waiting"} · ${clock(Math.floor(elapsedSeconds))} / ${clock(Math.ceil(seconds))} · ${clock(Math.ceil(remainingSeconds))} remaining`;
				return {
					content: [
						{
							type: "text" as const,
							text:
								status === "waiting"
									? text
									: status === "cancelled"
										? `Wait cancelled. ${text}`
										: `Waited ${seconds} seconds.${reason ? ` ${reason}` : ""}`,
						},
					],
					details: {},
					structuredContent: {
						status,
						seconds,
						elapsedSeconds,
						remainingSeconds,
					},
				};
			};
			if (signal?.aborted) return result("cancelled");
			onUpdate?.(result("waiting"));
			if (signal?.aborted) return result("cancelled");
			let finish!: () => void;
			const done = new Promise<void>((resolve) => {
				finish = resolve;
			});
			const timer = setTimeout(finish, seconds * 1000);
			const ticker = setInterval(() => onUpdate?.(result("waiting")), 1000);
			signal?.addEventListener("abort", finish, { once: true });
			try {
				await done;
				return result(signal?.aborted ? "cancelled" : "completed");
			} finally {
				clearTimeout(timer);
				clearInterval(ticker);
				signal?.removeEventListener("abort", finish);
			}
		},
	});
}
