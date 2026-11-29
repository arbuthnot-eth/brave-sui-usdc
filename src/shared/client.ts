import type { ExtRequest, ExtResponse } from './messages';

export async function extCall<T = unknown>(request: ExtRequest): Promise<T> {
  const response = (await chrome.runtime.sendMessage(request)) as ExtResponse<T>;
  if (!response) throw new Error('The extension background page did not respond.');
  if (!response.ok) throw new Error(response.error);
  return response.data;
}
