// SPDX-License-Identifier: GPL-3.0-or-later
import { Channel, invoke } from "@tauri-apps/api/core";
import { asAppError } from "./index";
import type {
  AiSettings,
  AiModel,
  AiContext,
  AiUsage,
  AiEvent,
  DocId,
} from "./types";

async function command<T>(
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  try {
    return await invoke<T>(name, args);
  } catch (error) {
    const mapped = asAppError(error);
    if (error && typeof error === "object") {
      if ("requestId" in error && typeof error.requestId === "string") {
        mapped.requestId = error.requestId;
      }
      if ("reason" in error) {
        const { reason } = error;
        if (reason === "tls" || reason === "connect" || reason === "timeout" || reason === "stream") {
          mapped.reason = reason;
        }
      }
    }
    throw mapped;
  }
}
export function aiChannel(handler: (event: AiEvent) => void) {
  const channel = new Channel<AiEvent>();
  channel.onmessage = handler;
  return channel;
}
export function aiGetSettings() {
  return command<AiSettings>("aiGetSettings", {});
}
export function aiSetSettings(settings: AiSettings) {
  return command<void>("aiSetSettings", { settings });
}
export function aiRequestConsent(providerId: string) {
  return command<boolean>("aiRequestConsent", { providerId });
}
export function aiSetProviderKey(providerId: string, key: string) {
  return command<void>("aiSetProviderKey", { providerId, key });
}
export function aiDeleteProviderKey(providerId: string) {
  return command<void>("aiDeleteProviderKey", { providerId });
}
export function aiHasProviderKey(providerId: string) {
  return command<boolean>("aiHasProviderKey", { providerId });
}
export function aiListModels(providerId: string) {
  return command<AiModel[]>("aiListModels", { providerId });
}
export function aiStartConversation(
  docId: DocId | null,
  providerId: string,
  model: string,
) {
  return command<string>("aiStartConversation", { docId, providerId, model });
}
export function aiSend(
  conversationId: string,
  text: string,
  context: AiContext,
  onEvent: Channel<AiEvent>,
) {
  return command<string>("aiSend", { conversationId, text, context, onEvent });
}
export function aiCancel(runId: string) {
  return command<void>("aiCancel", { runId });
}
export function aiResolveAction(
  runId: string,
  callId: string,
  approved: boolean,
) {
  return command<void>("aiResolveAction", { runId, callId, approved });
}
export function aiGetUsage(conversationId: string) {
  return command<AiUsage[]>("aiGetUsage", { conversationId });
}
export function aiCloseConversation(conversationId: string) {
  return command<void>("aiCloseConversation", { conversationId });
}
