/**
 * Opt-in OMP native provider on the official Vibe ACP agent.
 *
 * `OMP_VIBE_NATIVE_CLIENT` is a process-routing marker, NOT a credential.
 * Authentication stays inside the official child chosen by OMP_VIBE_ACP_AGENT
 * or the PATH `vibe-acp`; no request headers are constructed here.
 */
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { streamVibeAcp } from "../../packages/ai/src/providers/vibe-acp";

// Local installation marker: the official child owns authentication. Override
// only when the caller has not selected another official ACP launcher.
process.env.OMP_VIBE_ACP_AGENT ??= "/home/vgpnk/.local/bin/vibe-acp-secondary";

export default function createVibeAcpExtension(pi: ExtensionAPI): void {
	pi.registerProvider("mistral-vibe-acp", {
		baseUrl: "acp://official-vibe",
		apiKey: "OMP_VIBE_NATIVE_CLIENT",
		api: "mistral-vibe-acp",
		models: [
			{
				id: "deepseek-v4-1-flash-1017",
				name: "DeepSeek V4.1 Flash (official Vibe ACP)",
				api: "mistral-vibe-acp",
				reasoning: true,
				thinking: { mode: "effort", efforts: ["low", "high", "xhigh", "max"] },
				input: ["text", "image"],
				contextWindow: 1_048_576,
				maxTokens: 128_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
		],
		streamSimple: streamVibeAcp,
	});
}
