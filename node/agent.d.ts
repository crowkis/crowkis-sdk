export { Agent } from "./index";

/** Whether an error is the server saying it has no such feature for this caller (ERR ENTERPRISE, or an unknown command). */
export function voiceAddonMissing(error: unknown): boolean;

/** Resolves once every audio clip handed to the background has been stored. */
export function waitForAudioStores(): Promise<void>;
