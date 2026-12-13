/**
 * A bound around work that can outlive its usefulness. Chrome answers `sendMessage`, `executeScript` and
 * `captureVisibleTab` whenever the target document gets around to it — and never when its renderer is frozen, which is
 * exactly the moment a panel request needs an answer instead of a hang.
 */
export function withDeadline<T>(work: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	const { promise, resolve, reject } = Promise.withResolvers<T>();
	const timer = setTimeout(() => reject(new Error(message)), timeoutMs);
	work.then(
		value => {
			clearTimeout(timer);
			resolve(value);
		},
		error => {
			clearTimeout(timer);
			reject(error);
		},
	);
	return promise;
}
